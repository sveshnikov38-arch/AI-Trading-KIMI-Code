import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, it, expect } from 'vitest';
import { AtomicStateStore } from '../atomicDbSaver.ts';
import { evaluateEntryDecision, getApprovedExecutionSide, type StrategyMarketInput } from './strategyEngine.ts';
import { runProductionAutoEntryCoordinator } from './autoEntryCoordinator.ts';
import { evaluateExitPolicy } from './exitPolicy.ts';
import { executePaperTradeCloseTransaction } from './paperTradeTransaction.ts';
import { getCachedDB, requestDBSave, type DbStorageContext } from './dbStorageService.ts';
import type { AgentDecisionEnvelope } from './agentEngine.ts';
import { buildEcosystemConsistencyReport } from './ecosystemConsistencyService.ts';

function createTempDbContext(store: AtomicStateStore): { ctx: DbStorageContext; getCacheRef: () => any } {
  let cachedDBData: any = null;
  const virtualTrades: any[] = [];
  const aiKnowledgeBase: any[] = [];
  const prolivPeaks: any[] = [];
  const globalSettings: any = { virtualBalance: 1000 };

  const ctx: DbStorageContext = {
    getAtomicStore: () => store,
    getCachedDBData: () => cachedDBData,
    setCachedDBData: (d: any) => { cachedDBData = d; },
    getDbWriteTimeout: () => null,
    setDbWriteTimeout: () => {},
    getIsPostgresConfigured: () => false,
    getVirtualTrades: () => virtualTrades,
    getAiKnowledgeBase: () => aiKnowledgeBase,
    getProlivPeaks: () => prolivPeaks,
    getAgentExchangeLogs: () => [],
    getVirtualBalance: () => cachedDBData?.settings?.main?.virtualBalance ?? 1000,
    getStartOfDayBalance: () => 1000,
    getStartOfWeekBalance: () => 1000,
    getLastWeekCheckTime: () => Date.now(),
    getGlobalSettings: () => globalSettings,
    getOwnerId: () => 'e2e_owner',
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

  return { ctx, getCacheRef: () => cachedDBData };
}

function createValidMarketInput(overrides: Partial<StrategyMarketInput> = {}): StrategyMarketInput {
  return {
    symbol: 'BTCUSDT:weex',
    marketType: 'FUTURES',
    tradingMode: 'FUTURES',
    price: 50000,
    high: 50600,
    low: 49800,
    open: 49900,
    vwap: 50100,
    sar: 50500,
    rsi: 78,
    change24h: 12.5,
    volume24h: 5_000_000,
    avgVolume: 1_000_000,
    bidSpreadPct: 0.0005,
    orderBookImbalance: -0.4,
    action: 'SELL',
    side: 'SHORT',
    hunterScore: 85,
    bearScore: 85,
    committeeScore: 85,
    isCommitteeApproved: true,
    ...overrides
  };
}

describe('End-to-End Production Pipeline (E5)', () => {
  it('Case 1 (APPROVE): signal -> evaluateEntryDecision -> coordinator -> evaluateExitPolicy close -> requestDBSave persists closed trade and decisionBundle with same correlationId', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prod-e2e-approve-'));
    try {
      const dbPath = path.join(tmpDir, 'database.json');
      const store = new AtomicStateStore(dbPath);
      await store.saveState({
        settings: { main: { virtualBalance: 1000 } },
        trades: [],
        history: [],
        knowledge: [],
        decisionBundles: [],
        paperLedger: [],
        paperIntentLog: [],
        paperCloseLog: []
      });

      const { ctx } = createTempDbContext(store);
      // Load cachedDB before coordinator commits (ensuring stale cache survives pipeline)
      const cached = getCachedDB(ctx);
      expect(cached.decisionBundles).toHaveLength(0);

      const marketInput = createValidMarketInput();
      const entryDecision = evaluateEntryDecision(marketInput);
      expect(entryDecision.approved).toBe(true);
      expect(getApprovedExecutionSide(entryDecision)).toBe('SHORT');

      const now = Date.now();
      const hunterDecision: AgentDecisionEnvelope = {
        decisionId: `hunter_e2e_${now}`,
        agentName: 'HUNTER',
        signalId: entryDecision.signalId,
        strategyId: entryDecision.strategyId,
        strategyVersion: entryDecision.strategyVersion,
        action: 'APPROVE',
        confidence: 85,
        approved: true,
        decisionSource: 'RULE_ENGINE',
        rationale: 'E2E Hunter approve',
        createdAt: now
      };
      const bearDecision: AgentDecisionEnvelope = {
        decisionId: `bear_e2e_${now}`,
        agentName: 'BEAR',
        signalId: entryDecision.signalId,
        strategyId: entryDecision.strategyId,
        strategyVersion: entryDecision.strategyVersion,
        action: 'APPROVE',
        confidence: 85,
        approved: true,
        decisionSource: 'RULE_ENGINE',
        rationale: 'E2E Bear risk approve',
        createdAt: now
      };

      const coordResult = await runProductionAutoEntryCoordinator(
        {
          symbol: 'BTCUSDT:weex',
          isReal: false,
          marketInput,
          calculatedAmount: 100,
          leverage: 5,
          finalAiScore: 85,
          stopLoss: 51500,
          takeProfit: 48500,
          virtualBalance: 1000,
          sourcePath: 'MAIN_VIRTUAL'
        },
        {
          store,
          hunterDecision,
          bearDecision,
          isCommitteeConsensusEnabled: true
        }
      );

      expect(coordResult.executed).toBe(true);
      expect(coordResult.status).toBe('OPEN');
      expect(coordResult.decisionBundle.agentRuntime).toMatchObject({
        execution: 'ISOLATED_PARALLEL',
        agents: [
          { agentName: 'HUNTER', status: 'OK' },
          { agentName: 'BEAR', status: 'OK' }
        ]
      });
      expect(coordResult.trade).toBeDefined();
      expect(coordResult.trade.committeeDecisionId).toBe(coordResult.decisionBundle.committeeEnvelope?.decisionId);
      const correlationId = coordResult.correlationContext.correlationId;
      const tradeId = coordResult.trade.id;

      // Verify trade appeared in store before exit
      const midDisk = store.loadState<any>({});
      expect(midDisk.trades.some((t: any) => t.id === tradeId && t.correlationId === correlationId)).toBe(true);
      expect(midDisk.decisionBundles.some((b: any) => b.correlationId === correlationId)).toBe(true);
      expect(buildEcosystemConsistencyReport(midDisk).summary.errors).toBe(0);

      // Evaluate exit policy at profit target
      const exitDecision = evaluateExitPolicy(
        {
          id: tradeId,
          symbol: 'BTCUSDT:weex',
          side: 'SHORT',
          entryPrice: 50000,
          currentPrice: 48400,
          lowestPrice: 48400,
          amount: 100,
          leverage: 5,
          stopLoss: 51500,
          takeProfit: 48500,
          createdAt: now
        },
        {
          currentPrice: 48400,
          bid: 48395,
          ask: 48405,
          currentTime: now + 60_000
        },
        {
          minNormalAutoCloseNetPnlPct: 4.0
        }
      );

      expect(exitDecision.kind).toBe('FULL_CLOSE');
      expect(exitDecision.reasonCode).toBe('TAKE_PROFIT');

      const closeTx = await executePaperTradeCloseTransaction(store, {
        tradeId,
        closeEventId: `close_e2e_${now}`,
        correlationId,
        closeRatio: 1.0,
        pnl: 16,
        isFullClose: true,
        tradeUpdates: {
          closePrice: 48400,
          closeReason: exitDecision.reasonText,
          closeReasonCode: exitDecision.reasonCode
        }
      });
      expect(closeTx.success).toBe(true);

      // Simulate stale cachedDB flush via requestDBSave
      await requestDBSave(ctx);

      // Reload raw JSON from disk and verify both closed trade and decisionBundle survived
      const finalDisk = JSON.parse(fs.readFileSync(dbPath, 'utf-8'));
      const closedTrade = (finalDisk.history || []).find((t: any) => t.id === tradeId);
      expect(closedTrade).toBeDefined();
      expect(closedTrade.status).toBe('CLOSED');
      expect(closedTrade.correlationId).toBe(correlationId);

      const savedBundle = (finalDisk.decisionBundles || []).find((b: any) => b.correlationId === correlationId);
      expect(savedBundle).toBeDefined();
      expect(savedBundle.correlationId).toBe(correlationId);
      expect(savedBundle.lifecycleStatus).toBe('CLOSED');
      expect(buildEcosystemConsistencyReport(finalDisk).summary.errors).toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Case 2 (Bear veto REJECT): returns REJECTED, balance delta = 0, and persists rejected decisionBundle on disk', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prod-e2e-veto-'));
    try {
      const dbPath = path.join(tmpDir, 'database.json');
      const store = new AtomicStateStore(dbPath);
      await store.saveState({
        settings: { main: { virtualBalance: 1000 } },
        trades: [],
        history: [],
        knowledge: [],
        decisionBundles: [],
        paperLedger: [],
        paperIntentLog: [],
        paperCloseLog: []
      });

      const { ctx } = createTempDbContext(store);
      getCachedDB(ctx);

      const marketInput = createValidMarketInput();
      const entryDecision = evaluateEntryDecision(marketInput);
      expect(entryDecision.approved).toBe(true);

      const now = Date.now();
      const hunterDecision: AgentDecisionEnvelope = {
        decisionId: `hunter_veto_${now}`,
        agentName: 'HUNTER',
        signalId: entryDecision.signalId,
        strategyId: entryDecision.strategyId,
        strategyVersion: entryDecision.strategyVersion,
        action: 'APPROVE',
        confidence: 85,
        approved: true,
        decisionSource: 'RULE_ENGINE',
        rationale: 'E2E Hunter approve',
        createdAt: now
      };
      const bearVetoDecision: AgentDecisionEnvelope = {
        decisionId: `bear_veto_${now}`,
        agentName: 'BEAR',
        signalId: entryDecision.signalId,
        strategyId: entryDecision.strategyId,
        strategyVersion: entryDecision.strategyVersion,
        action: 'REJECT',
        confidence: 92,
        approved: false,
        decisionSource: 'RULE_ENGINE',
        rationale: 'E2E Bear risk veto',
        createdAt: now
      };

      const vetoResult = await runProductionAutoEntryCoordinator(
        {
          symbol: 'BTCUSDT:weex',
          isReal: false,
          marketInput,
          calculatedAmount: 100,
          leverage: 5,
          finalAiScore: 85,
          virtualBalance: 1000,
          sourcePath: 'MAIN_VIRTUAL'
        },
        {
          store,
          hunterDecision,
          bearDecision: bearVetoDecision,
          isCommitteeConsensusEnabled: true
        }
      );

      expect(vetoResult.executed).toBe(false);
      expect(vetoResult.status).toBe('REJECTED');

      // Flush stale cache via requestDBSave and verify bundle survives
      await requestDBSave(ctx);

      const finalDisk = JSON.parse(fs.readFileSync(dbPath, 'utf-8'));
      expect(finalDisk.settings.main.virtualBalance).toBe(1000);
      expect(finalDisk.trades).toHaveLength(0);

      const vetoBundle = (finalDisk.decisionBundles || []).find(
        (b: any) => b.correlationId === vetoResult.correlationContext.correlationId
      );
      expect(vetoBundle).toBeDefined();
      expect(vetoBundle.verdict).toBe('VETO');
      expect(vetoBundle.committeeEnvelope?.rejectionReason).toBe('RISK_VETO');
      expect(vetoBundle.bearEnvelope?.approved).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
