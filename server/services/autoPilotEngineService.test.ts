import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, it, expect, vi } from 'vitest';
import { AtomicStateStore } from '../atomicDbSaver.ts';
import { AutopilotEngineService } from './autoPilotEngineService.ts';
import { resetEarlyDecisionLedgerForTest } from './preAgentDecisionLedger.ts';

describe('AutopilotEngineService', () => {
  it('initializes dependencies and tracks state correctly', () => {
    const mockDeps: any = {
      getGlobalSettings: () => ({ isAutopilotEnabled: false }),
      getCacheSignals: () => ({ data: [] }),
      getVirtualTrades: () => [],
      pushVirtualTrade: vi.fn(),
      getVirtualBalance: () => 500,
      setVirtualBalance: vi.fn(),
      getStartOfDayBalance: () => 500,
      getGlobalCcxtTickers: () => ({}),
      getGlobalTrueOhlcv: () => ({}),
      getGlobalAdx: () => ({}),
      getGlobalAtr: () => ({}),
      getGlobalOrderBookHistory: () => ({}),
      getOrderBookImbalance: () => ({}),
      getGlobalMarketPulse: () => ({ sentiment: 'NEUTRAL', bias: 0 }),
      getProlivPeaks: () => [],
      getAutopilotFailedSymbols: () => new Set(),
      getAiKnowledgeBase: () => [],
      readLocalDB: () => ({}),
      isCircuitBreakerActive: () => false,
      acquireExecutionLock: () => true,
      isWeexApiSupported: () => true,
      getCcxtClient: vi.fn(),
      fetchCachedRealBalance: vi.fn(),
      executeRealOpenOnExchange: vi.fn(),
      executeRealCloseOnExchange: vi.fn(),
      executeRealPartialCloseOnExchange: vi.fn(),
      setRealTradeSlTpOnExchange: vi.fn(),
      saveTradeDB: vi.fn(),
      saveBalanceDB: vi.fn(),
      saveSettings: vi.fn(),
      sendTelegramMessage: vi.fn(),
      emitSignalsUpdated: vi.fn(),
      runAiGeneration: vi.fn(),
      getWallAdjustedTp: vi.fn()
    };

    const service = new AutopilotEngineService(mockDeps);
    expect(service.getSymbolsUndergoingRealOpen()).toBeInstanceOf(Set);
    expect(service.getCommitteeVetoShadowStats().wouldHaveBlockedCount).toBe(0);
    expect(service.getCommitteeVetoShadowStats().totalRealEntriesChecked).toBe(0);
  });

  it('safely exits early when autopilot is disabled in settings', async () => {
    const mockDeps: any = {
      getGlobalSettings: () => ({ isAutopilotEnabled: false }),
      getCacheSignals: () => ({ data: [{ symbol: 'BTCUSDT', aiScore: 99 }] }),
      getVirtualTrades: () => [],
      pushVirtualTrade: vi.fn(),
      getVirtualBalance: () => 500,
      setVirtualBalance: vi.fn(),
      getStartOfDayBalance: () => 500,
      getGlobalCcxtTickers: () => ({}),
      getGlobalTrueOhlcv: () => ({}),
      getGlobalAdx: () => ({}),
      getGlobalAtr: () => ({}),
      getGlobalOrderBookHistory: () => ({}),
      getOrderBookImbalance: () => ({}),
      getGlobalMarketPulse: () => ({ sentiment: 'NEUTRAL', bias: 0 }),
      getProlivPeaks: () => [],
      getAutopilotFailedSymbols: () => new Set(),
      getAiKnowledgeBase: () => [],
      readLocalDB: () => ({}),
      isCircuitBreakerActive: () => false,
      acquireExecutionLock: () => true,
      isWeexApiSupported: () => true,
      getCcxtClient: vi.fn(),
      fetchCachedRealBalance: vi.fn(),
      executeRealOpenOnExchange: vi.fn(),
      executeRealCloseOnExchange: vi.fn(),
      executeRealPartialCloseOnExchange: vi.fn(),
      setRealTradeSlTpOnExchange: vi.fn(),
      saveTradeDB: vi.fn(),
      saveBalanceDB: vi.fn(),
      saveSettings: vi.fn(),
      sendTelegramMessage: vi.fn(),
      emitSignalsUpdated: vi.fn(),
      runAiGeneration: vi.fn(),
      getWallAdjustedTp: vi.fn()
    };

    const service = new AutopilotEngineService(mockDeps);
    await service.runAutopilotAndVirtualTradeEntry();
    expect(mockDeps.pushVirtualTrade).not.toHaveBeenCalled();
  });

  it('passes the durable decision store into the production autopilot engine', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-service-store-'));
    const store = new AtomicStateStore(path.join(tempDir, 'database.json'));
    store.writeDirect({ trades: [], settings: { main: { virtualBalance: 500 } }, decisionBundles: [] });
    resetEarlyDecisionLedgerForTest();
    const mockDeps: any = {
      getGlobalSettings: () => ({ isAutopilotEnabled: true, tradingMode: 'virtual', allowedTradingDirections: 'BOTH' }),
      getCacheSignals: () => ({ data: [{ id: 'low-score', rawSymbol: 'BTC/USDT', signal: 'LONG', aiScore: 10, price: 100 }] }),
      getVirtualTrades: () => [], pushVirtualTrade: vi.fn(), getVirtualBalance: () => 500,
      setVirtualBalance: vi.fn(), getStartOfDayBalance: () => 500,
      getGlobalCcxtTickers: () => ({}), getGlobalTrueOhlcv: () => ({}), getGlobalAdx: () => ({}),
      getGlobalAtr: () => ({}), getGlobalOrderBookHistory: () => ({}), getOrderBookImbalance: () => ({}),
      getGlobalMarketPulse: () => ({ sentiment: 'NEUTRAL', bias: 0 }), getProlivPeaks: () => [],
      getAutopilotFailedSymbols: () => new Set(), getAiKnowledgeBase: () => [], readLocalDB: () => ({}),
      isCircuitBreakerActive: () => false, acquireExecutionLock: () => true, isWeexApiSupported: () => true,
      getCcxtClient: vi.fn(), fetchCachedRealBalance: vi.fn(), executeRealOpenOnExchange: vi.fn(),
      executeRealCloseOnExchange: vi.fn(), executeRealPartialCloseOnExchange: vi.fn(),
      setRealTradeSlTpOnExchange: vi.fn(), saveTradeDB: vi.fn(), saveBalanceDB: vi.fn(),
      saveSettings: vi.fn(), sendTelegramMessage: vi.fn(), emitSignalsUpdated: vi.fn(),
      runAiGeneration: vi.fn(), getWallAdjustedTp: vi.fn(), decisionStore: store
    };

    try {
      await new AutopilotEngineService(mockDeps).runAutopilotAndVirtualTradeEntry();
      const state = store.loadState<any>({});
      expect(state.decisionBundles).toHaveLength(1);
      expect(state.decisionBundles[0]).toMatchObject({
        rejectionReasonCode: 'SCANNER_SCORE_BELOW_70', decisionStage: 'PRE_AGENT',
        agentEvaluationEligible: false
      });
      expect(mockDeps.pushVirtualTrade).not.toHaveBeenCalled();
    } finally {
      resetEarlyDecisionLedgerForTest();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
