import express from 'express';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createKnowledgeRouter, type KnowledgeRouterContext } from './knowledgeRoutes.ts';
import { buildAgentRuleExecutionContract } from '../services/agentRuleExecutionContract.ts';
import { submitKnowledgeGovernanceProposal } from '../services/knowledgeGovernanceService.ts';

const tempDirs: string[] = [];
const envKeys = [
  'HUNTER_RULE_LEARNING_PATH', 'BEAR_RULE_LEARNING_PATH',
  'SCOUT_OBSERVATION_LEARNING_PATH', 'BULL_ANALYST_OBSERVATION_LEARNING_PATH',
  'RISK_MANAGER_OBSERVATION_LEARNING_PATH', 'POSITION_MANAGER_OBSERVATION_LEARNING_PATH',
  'ARCHIVIST_OBSERVATION_LEARNING_PATH', 'RETROSPECTIVE_OBSERVATION_LEARNING_PATH',
  'COMMITTEE_OBSERVATION_LEARNING_PATH'
];
const previousEnv = new Map<string, string | undefined>();

function setup(candidateOverrides: any = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-governance-routes-'));
  tempDirs.push(dir);
  for (const key of envKeys) {
    previousEnv.set(key, process.env[key]);
    process.env[key] = path.join(dir, `${key}.json`);
  }
  const candidate = {
    id: 'hunter-candidate', agent: 'HUNTER', text: 'Strict shadow hypothesis',
    lifecycleStatus: 'CANDIDATE', status: 'SHADOW', ruleFamilyId: 'hunter-family', ruleVersion: 1,
    activation: 'MANUAL_ONLY', affectsTradingDecisions: false,
    executionContract: buildAgentRuleExecutionContract({
      symbol: 'BTC/USDT', side: 'LONG', signalFamily: 'SAR', marketRegime: 'RANGING',
      market: 'PAPER', marketType: 'FUTURES', direction: 'POSITIVE_CONTRIBUTION'
    }),
    evidence: {
      sampleSize: 30, coveragePct: 100, isStrictIndependentOos: true,
      agentContributionDeltaCI95: { low: 0.1, high: 0.8, mean: 0.4 }
    },
    createdAt: 1000, updatedAt: 1000,
    ...candidateOverrides
  };
  fs.writeFileSync(process.env.HUNTER_RULE_LEARNING_PATH!, JSON.stringify({
    schemaVersion: 1, agent: 'HUNTER', samples: [], candidates: [candidate], updatedAt: 1000, lastRunAt: 1000, lastRun: null
  }));
  return { dir, candidate, governanceFilePath: path.join(dir, 'governance.json') };
}

function routerContext(initial: any[], governanceFilePath: string) {
  let kb = initial;
  const persistKnowledgeBase = vi.fn(async (rules: any[]) => { kb = rules; });
  const ctx: KnowledgeRouterContext = {
    getKnowledgeBase: () => kb,
    setKnowledgeBase: rules => { kb = rules; },
    saveKnowledgeDB: vi.fn(async () => {}),
    deleteKnowledgeDB: vi.fn(async () => {}),
    getModelWeights: () => ({}), getModelStatus: () => ({}),
    runAiGeneration: vi.fn(async () => ({})),
    getArchivistPrompt: () => '', getRuleTesterPrompt: () => '',
    safeJsonParse: (_value, fallback) => fallback,
    getJaccardSimilarity: () => 0,
    runSmartArchivistCycle: vi.fn(async () => ({})),
    runNewAIPerformanceOptimizationCircuit: vi.fn(async () => ({})),
    getAgentExchangeLogs: () => [], getCachedDB: () => ({}),
    requestDBSave: vi.fn(), flushDB: vi.fn(), getDb: () => null,
    isFirebaseFirestoreDisabled: true, OWNER_ID: 'owner',
    streamEmitter: { emit: vi.fn(() => true) }, getVirtualTrades: () => [],
    getCommitteeVetoShadowStats: () => ({}), getMarketRegime: () => 'RANGING', log400: vi.fn(),
    getGlobalSettings: () => ({}), persistKnowledgeBase, governanceFilePath
  };
  return { ctx, persistKnowledgeBase, getKb: () => kb };
}

async function withServer(ctx: KnowledgeRouterContext, run: (base: string) => Promise<void>) {
  const app = express();
  app.use(express.json());
  app.use('/api', createKnowledgeRouter(ctx));
  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as any;
  try { await run(`http://127.0.0.1:${address.port}/api`); }
  finally { await new Promise<void>(resolve => server.close(() => resolve())); }
}

async function post(base: string, route: string, body: any) {
  const response = await fetch(`${base}${route}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() as any };
}

afterEach(() => {
  for (const key of envKeys) {
    const previous = previousEnv.get(key);
    if (previous === undefined) delete process.env[key]; else process.env[key] = previous;
  }
  previousEnv.clear();
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('agent governance API', () => {
  it('exposes nine canonical roles and read-only proposals without authorizing REAL orders', async () => {
    const { governanceFilePath } = setup();
    const { ctx, persistKnowledgeBase } = routerContext([], governanceFilePath);
    await withServer(ctx, async base => {
      const status = await fetch(`${base}/agent-governance/status`).then(response => response.json()) as any;
      expect(status.success).toBe(true);
      expect(status.data.agents).toHaveLength(9);
      expect(status.data.automaticActivation).toBe(false);
      expect(status.data.realOrdersAuthorized).toBe(false);
      expect(status.data.agents.find((agent: any) => agent.id === 'HUNTER').candidates[0].executable).toBe(true);
      expect(status.data.agents.find((agent: any) => agent.id === 'ARCHIVIST').lifecycleObservation.channel).toBe('DURABLE_GOVERNANCE_PROPOSALS_AND_AUDIT');
      const hunterDetails = await fetch(`${base}/agent-governance/agents/HUNTER`).then(response => response.json()) as any;
      expect(hunterDetails.data.detailedLearning.agent).toBe('HUNTER');
      expect(hunterDetails.data.detailedLearning.versions[0].id).toBe('hunter-candidate');
      const scoutDetails = await fetch(`${base}/agent-governance/agents/SCOUT`).then(response => response.json()) as any;
      expect(scoutDetails.data.detailedLearning.agent).toBe('SCOUT');
      expect(scoutDetails.data.detailedLearning.methodology.counterfactualAvailable).toBe(false);
      const invalid = await fetch(`${base}/agent-governance/agents/UNKNOWN`);
      expect(invalid.status).toBe(400);
      expect(persistKnowledgeBase).not.toHaveBeenCalled();
    });
  });

  it('requires confirmation and a valid contract for activation, then supports exact rollback', async () => {
    const { governanceFilePath } = setup();
    const old = { id: 'old', agent: 'HUNTER', lifecycleStatus: 'ACTIVE', ruleFamilyId: 'hunter-family', ruleVersion: 0 };
    const { ctx, persistKnowledgeBase, getKb } = routerContext([old], governanceFilePath);
    await withServer(ctx, async base => {
      const denied = await post(base, '/agent-governance/agents/HUNTER/candidates/hunter-candidate/activate', { confirmed: false, actor: 'owner' });
      expect(denied.status).toBe(400);
      expect(persistKnowledgeBase).not.toHaveBeenCalled();
      const activated = await post(base, '/agent-governance/agents/HUNTER/candidates/hunter-candidate/activate', { confirmed: true, actor: 'owner' });
      expect(activated.status).toBe(200);
      expect(getKb().find(rule => rule.id === 'hunter-candidate')).toMatchObject({ lifecycleStatus: 'ACTIVE', affectsTradingDecisions: true });
      const activationId = activated.body.data.activation.id;
      const rolledBack = await post(base, `/agent-governance/activations/${activationId}/rollback`, { confirmed: true, actor: 'owner' });
      expect(rolledBack.status).toBe(200);
      expect(getKb().some(rule => rule.id === 'hunter-candidate')).toBe(false);
      expect(getKb().find(rule => rule.id === 'old')?.lifecycleStatus).toBe('ACTIVE');
    });
  });

  it('rejects a candidate without executionContract and applies/rolls back proposals only manually', async () => {
    const { governanceFilePath } = setup({ executionContract: undefined });
    const target = { id: 'target', agent: 'SCOUT', text: 'target', successRate: 0.8 };
    const { ctx, persistKnowledgeBase, getKb } = routerContext([target], governanceFilePath);
    const { proposal } = await submitKnowledgeGovernanceProposal({
      action: 'PROPOSE_ARCHIVE', source: 'MANUAL', targetRuleId: 'target', reason: 'manual review', cycleKey: 'api-test'
    }, [target], { filePath: governanceFilePath, nowTs: 1000 });
    await withServer(ctx, async base => {
      const invalid = await post(base, '/agent-governance/agents/HUNTER/candidates/hunter-candidate/activate', { confirmed: true, actor: 'owner' });
      expect(invalid.status).toBe(400);
      expect(invalid.body.error).toBe('CANDIDATE_EXECUTION_CONTRACT_INVALID');
      const applied = await post(base, `/agent-governance/proposals/${proposal.id}/apply`, { confirmed: true, actor: 'owner' });
      expect(applied.status).toBe(200);
      expect(getKb()[0].lifecycleStatus).toBe('ARCHIVED');
      const rolledBack = await post(base, `/agent-governance/proposals/${proposal.id}/rollback`, { confirmed: true, actor: 'owner' });
      expect(rolledBack.status).toBe(200);
      expect(getKb()[0].isArchived).toBeUndefined();
      expect(persistKnowledgeBase).toHaveBeenCalledTimes(2);
    });
  });
});
