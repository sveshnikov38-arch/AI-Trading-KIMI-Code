import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import { describe, it, expect, vi } from 'vitest';
import { createAiRoutes, type AiRoutesContext } from './aiRoutes.ts';
import { AtomicStateStore } from '../atomicDbSaver.ts';
import { getCachedDB, requestDBSave, type DbStorageContext } from '../services/dbStorageService.ts';

function createTestHarness(tmpDir: string, aiMock: (params: any) => Promise<any>, knowledgeBase: any[] = []) {
  const dbPath = path.join(tmpDir, 'database.json');
  const atomicStore = new AtomicStateStore(dbPath);
  let cachedDBData: any = null;

  const dbCtx: DbStorageContext = {
    getAtomicStore: () => atomicStore,
    getCachedDBData: () => cachedDBData,
    setCachedDBData: (d: any) => { cachedDBData = d; },
    getDbWriteTimeout: () => null,
    setDbWriteTimeout: () => {},
    getIsPostgresConfigured: () => false,
    getVirtualTrades: () => [],
    getAiKnowledgeBase: () => [],
    getProlivPeaks: () => [],
    getAgentExchangeLogs: () => [],
    getVirtualBalance: () => 1000,
    getStartOfDayBalance: () => 1000,
    getStartOfWeekBalance: () => 1000,
    getLastWeekCheckTime: () => Date.now(),
    getGlobalSettings: () => ({}),
    getOwnerId: () => 'test_owner',
    getFirebaseDb: () => null,
    getIsFirebaseFirestoreDisabled: () => true,
    setIsFirebaseFirestoreDisabled: () => {},
    getIsSyncingToFirebase: () => false,
    setIsSyncingToFirebase: () => {},
    getSyncedTradesCache: () => new Map(),
    getSyncedKnowledgeCache: () => new Map(),
    getLastSyncedSettingsStr: () => '',
    setLastSyncedSettingsStr: () => {},
    getLastSyncedReportsStr: () => '',
    setLastSyncedReportsStr: () => {},
    getLastSyncedLogsStr: () => '',
    setLastSyncedLogsStr: () => {}
  };

  const app = express();
  app.use(express.json({ limit: '1mb' }));

  const aiCtx: Partial<AiRoutesContext> = {
    getGlobalSettings: () => ({}),
    getVirtualTrades: () => [],
    getKnowledgeBase: () => knowledgeBase,
    getSocialSentiment: () => ({}),
    getSignalsCache: () => [],
    runAiGeneration: aiMock,
    getCommitteePrompt: (rules: string, dataStr: string) => `PROMPT:${rules}\n${dataStr}`,
    safeJsonParse: (str: string, fallback: any) => {
      try { return JSON.parse(str); } catch { return fallback; }
    },
    runDeterministicQuantCommitteeFallback: (data: any[]) =>
      data.map((d) => ({
        symbol: d.symbol,
        bullDecision: 'LONG',
        bearDecision: 'NEUTRAL',
        judgeDecision: 'NEUTRAL',
        aiScore: 55
      })),
    getBlacklistedPatterns: () => ({}),
    getPendingAiTasks: () => new Map(),
    DEFAULT_BASELINE_EXPERT_INSTRUCTIONS: '',
    getCachedDB: () => getCachedDB(dbCtx),
    requestDBSave: () => requestDBSave(dbCtx)
  };

  app.use('/api', createAiRoutes(aiCtx as AiRoutesContext));
  return { app, atomicStore };
}

describe('POST /api/ai-run-scanner aiCommitteeHistory persistence (E3)', () => {
  it('appends non-fallback AI committee results to aiCommitteeHistory and caps at 500 entries', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-committee-hist-'));
    const prevOffline = process.env.OFFLINE_MODE;
    const prevKey = process.env.GEMINI_API_KEY;

    try {
      const preExisting = Array.from({ length: 499 }, (_, i) => ({
        timestamp: Date.now() - 10000 + i,
        symbol: `OLD${i}USDT`,
        bullDecision: 'LONG',
        bearDecision: 'SHORT',
        judgeDecision: 'NEUTRAL',
        aiScore: 50
      }));
      const store = new AtomicStateStore(path.join(tmpDir, 'database.json'));
      await store.saveState({
        settings: {},
        trades: [],
        knowledge: [],
        aiCommitteeHistory: preExisting
      });

      process.env.OFFLINE_MODE = '0';
      process.env.GEMINI_API_KEY = 'synthetic-test-key';

      const { app, atomicStore } = createTestHarness(tmpDir, async () => ({
        isFallback: false,
        text: JSON.stringify([
          {
            symbol: 'BTCUSDT',
            bullDecision: 'LONG',
            bearDecision: 'NEUTRAL',
            judgeDecision: 'LONG',
            aiScore: 84
          },
          {
            symbol: 'ETHUSDT',
            bullDecision: 'NEUTRAL',
            bearDecision: 'SHORT',
            judgeDecision: 'SHORT',
            aiScore: 79
          }
        ])
      }));

      const server = app.listen(0);
      const port = (server.address() as any).port;
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/ai-run-scanner`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ data: [{ symbol: 'BTCUSDT' }, { symbol: 'ETHUSDT' }] })
        });
        expect(res.status).toBe(200);
        const json = await res.json();
        expect(json.success).toBe(true);
        expect(json.fallback).toBe(false);
        expect(json.result).toHaveLength(2);

        const persisted = atomicStore.loadState<any>({});
        expect(persisted.aiCommitteeHistory).toHaveLength(500);
        const lastTwo = persisted.aiCommitteeHistory.slice(-2);
        expect(lastTwo[0]).toMatchObject({
          symbol: 'BTCUSDT',
          bullDecision: 'LONG',
          bearDecision: 'NEUTRAL',
          judgeDecision: 'LONG',
          aiScore: 84
        });
        expect(typeof lastTwo[0].timestamp).toBe('number');
        expect(lastTwo[1]).toMatchObject({
          symbol: 'ETHUSDT',
          bullDecision: 'NEUTRAL',
          bearDecision: 'SHORT',
          judgeDecision: 'SHORT',
          aiScore: 79
        });
      } finally {
        server.close();
      }
    } finally {
      if (prevOffline === undefined) delete process.env.OFFLINE_MODE;
      else process.env.OFFLINE_MODE = prevOffline;
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevKey;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('does NOT write to aiCommitteeHistory when fallback response or OFFLINE_MODE is used', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-committee-fallback-'));
    const prevOffline = process.env.OFFLINE_MODE;
    const prevKey = process.env.GEMINI_API_KEY;

    try {
      const store = new AtomicStateStore(path.join(tmpDir, 'database.json'));
      await store.saveState({
        settings: {},
        trades: [],
        knowledge: [],
        aiCommitteeHistory: []
      });

      // Case A: isFallback === true from runAiGeneration
      process.env.OFFLINE_MODE = '0';
      process.env.GEMINI_API_KEY = 'synthetic-test-key';
      const runAiSpy = vi.fn(async () => ({
        isFallback: true,
        text: JSON.stringify([{ symbol: 'SOLUSDT', bullDecision: 'LONG', bearDecision: 'LONG', judgeDecision: 'LONG', aiScore: 70 }])
      }));
      const { app, atomicStore } = createTestHarness(tmpDir, runAiSpy);
      const server = app.listen(0);
      const port = (server.address() as any).port;
      try {
        const res1 = await fetch(`http://127.0.0.1:${port}/api/ai-run-scanner`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ data: [{ symbol: 'SOLUSDT' }] })
        });
        const json1 = await res1.json();
        expect(json1.fallback).toBe(true);
        expect(runAiSpy).toHaveBeenCalledTimes(1);

        // Case B: OFFLINE_MODE === '1'
        process.env.OFFLINE_MODE = '1';
        const res2 = await fetch(`http://127.0.0.1:${port}/api/ai-run-scanner`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ data: [{ symbol: 'XRPUSDT' }] })
        });
        const json2 = await res2.json();
        expect(json2.fallback).toBe(true);

        const persisted = atomicStore.loadState<any>({});
        expect(persisted.aiCommitteeHistory).toHaveLength(0);
      } finally {
        server.close();
      }
    } finally {
      if (prevOffline === undefined) delete process.env.OFFLINE_MODE;
      else process.env.OFFLINE_MODE = prevOffline;
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevKey;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});


describe('AI prompt knowledge lifecycle isolation', () => {
  it('never sends candidate, shadow or superseded rules to the scanner prompt', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-prompt-lifecycle-'));
    const prevOffline = process.env.OFFLINE_MODE;
    const prevKey = process.env.GEMINI_API_KEY;
    const prompts: string[] = [];
    const rules = [
      { id: 'active', text: 'ACTIVE_RULE_ALLOWED' },
      { id: 'candidate', text: 'CANDIDATE_SECRET', lifecycleStatus: 'CANDIDATE', isArchived: false },
      { id: 'shadow', text: 'SHADOW_SECRET', lifecycleStatus: 'SHADOW', isArchived: false },
      { id: 'old', text: 'SUPERSEDED_SECRET', lifecycleStatus: 'SUPERSEDED', isArchived: false },
      { id: 'archived', text: 'ARCHIVED_SECRET', isArchived: true }
    ];

    try {
      process.env.OFFLINE_MODE = '0';
      process.env.GEMINI_API_KEY = 'synthetic-test-key';
      const { app } = createTestHarness(tmpDir, async params => {
        prompts.push(params.contents[0].parts[0].text);
        return {
          isFallback: false,
          text: JSON.stringify([{ symbol: 'BTCUSDT', judgeDecision: 'NEUTRAL', aiScore: 50 }])
        };
      }, rules);
      const server = app.listen(0);
      const port = (server.address() as any).port;
      try {
        const response = await fetch(`http://127.0.0.1:${port}/api/ai-run-scanner`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ data: [{ symbol: 'BTCUSDT' }] })
        });
        expect(response.status).toBe(200);
        expect(prompts).toHaveLength(1);
        expect(prompts[0]).toContain('ACTIVE_RULE_ALLOWED');
        expect(prompts[0]).not.toContain('CANDIDATE_SECRET');
        expect(prompts[0]).not.toContain('SHADOW_SECRET');
        expect(prompts[0]).not.toContain('SUPERSEDED_SECRET');
        expect(prompts[0]).not.toContain('ARCHIVED_SECRET');
      } finally {
        server.close();
      }
    } finally {
      if (prevOffline === undefined) delete process.env.OFFLINE_MODE;
      else process.env.OFFLINE_MODE = prevOffline;
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevKey;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});


describe('POST /api/backtest/production-path', () => {
  it('returns an isolated modelled ledger without writing the route store', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'production-backtest-route-'));
    try {
      const { app } = createTestHarness(tmpDir, vi.fn());
      const server = app.listen(0);
      const port = (server.address() as any).port;
      try {
        const decisionTime = 1_700_000_000_000;
        const response = await fetch(`http://127.0.0.1:${port}/api/backtest/production-path`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            settings: { tradingMode: 'virtual', tradingMarketMode: 'FUTURES' },
            decisions: [{
              id: 'route-early-rejection',
              decisionTime,
              signal: { id: 'low', rawSymbol: 'BTC/USDT', signal: 'LONG', aiScore: 1, price: 100 },
              candles: [
                [decisionTime + 60_000, 100, 101, 99, 100],
                [decisionTime + 120_000, 100, 101, 99, 100]
              ]
            }],
            options: { bootstrapIterations: 10, randomBaselineIterations: 10 }
          })
        });
        expect(response.status).toBe(200);
        const json = await response.json();
        expect(json.success).toBe(true);
        expect(json.data).toMatchObject({
          methodology: 'WEEX_PRODUCTION_PATH_BACKTEST_V1',
          evidenceClass: 'HISTORICAL_MODELLED_BACKTEST_NOT_NATURAL_FORWARD_OOS'
        });
        expect(json.data.ledger[0]).toMatchObject({
          id: 'route-early-rejection', agentEvaluationEligible: false, executed: false
        });
        expect(json.data.coverage.preArbiter).toBe(1);
        expect(fs.existsSync(path.join(tmpDir, 'database.json'))).toBe(false);
      } finally {
        server.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('rejects missing decisions and excessive request sizes before execution', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'production-backtest-route-validation-'));
    try {
      const { app } = createTestHarness(tmpDir, vi.fn());
      const server = app.listen(0);
      const port = (server.address() as any).port;
      try {
        const missing = await fetch(`http://127.0.0.1:${port}/api/backtest/production-path`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
        });
        expect(missing.status).toBe(400);
        const excessive = await fetch(`http://127.0.0.1:${port}/api/backtest/production-path`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ decisions: Array.from({ length: 101 }, () => ({})) })
        });
        expect(excessive.status).toBe(413);
      } finally {
        server.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
