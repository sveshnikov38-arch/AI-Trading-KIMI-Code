import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AtomicStateStore } from '../atomicDbSaver.ts';
import { runAutopilotAndVirtualTradeEntry, type AutoPilotEngineDependencies } from './autoPilotEngine.ts';
import { resetEarlyDecisionLedgerForTest } from './preAgentDecisionLedger.ts';

let tempDir = '';
let store: AtomicStateStore;

beforeEach(() => {
  resetEarlyDecisionLedgerForTest();
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'early-autopilot-'));
  store = new AtomicStateStore(path.join(tempDir, 'database.json'));
  store.writeDirect({ trades: [], settings: { main: { virtualBalance: 1000 } }, decisionBundles: [] });
});

afterEach(() => {
  resetEarlyDecisionLedgerForTest();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function makeDeps(settingsOverrides: Record<string, any> = {}, signalOverrides: Record<string, any> = {}, trades: any[] = []) {
  const settings: any = {
    isAutopilotEnabled: true,
    tradingMode: 'virtual',
    tradingExecutionMode: 'auto',
    tradingMarketMode: 'FUTURES',
    autopilotAggressiveness: 'aggressive',
    allowedTradingDirections: 'BOTH',
    maxActivePositionsVirtual: 6,
    maxSameDirectionPositions: 3,
    virtualBalance: 1000,
    isCommitteeConsensusCheckEnabled: false,
    ...settingsOverrides
  };
  const signal: any = {
    id: 'signal-early-1', rawSymbol: 'BTC/USDT', signal: 'LONG', aiScore: 98,
    price: 100, type: 'SAR REVERSAL', volumeSpike: 2, volume24h: 500000, rsi: 50,
    ...signalOverrides
  };
  const executeMainVirtualAutoEntry = vi.fn(async () => ({ executed: false, status: 'REJECTED', reason: 'TEST_STOP' }));
  const executeMainRealAutoEntry = vi.fn();
  const executeRealOpenOnExchange = vi.fn();
  const pushVirtualTrade = vi.fn();
  const setVirtualBalance = vi.fn();
  const deps: AutoPilotEngineDependencies = {
    getGlobalSettings: () => settings,
    getCacheSignals: () => ({ data: [signal], lastUpdated: Date.now(), marketRegime: 'RANGING', marketHealth: 80, btcTrend24h: 0.5 }),
    getVirtualTrades: () => trades,
    pushVirtualTrade,
    getVirtualBalance: () => 1000,
    setVirtualBalance,
    getStartOfDayBalance: () => 1000,
    getGlobalCcxtTickers: () => ({}),
    getGlobalTrueOhlcv: () => ({}),
    getGlobalAdx: () => ({}),
    getGlobalAtr: () => ({}),
    getGlobalOrderBookHistory: () => ({}),
    getOrderBookImbalance: () => ({}),
    getGlobalMarketPulse: () => ({ sentiment: 'NEUTRAL', bias: 0 }),
    getProlivPeaks: () => [],
    getAutopilotFailedSymbols: () => new Set(),
    getSymbolsUndergoingRealOpen: () => new Set(),
    committeeVetoShadowStats: { totalRealEntriesChecked: 0, wouldHaveBlockedCount: 0 },
    isCircuitBreakerActive: () => false,
    acquireExecutionLock: () => true,
    isWeexApiSupported: () => true,
    getCcxtClient: vi.fn(),
    fetchCachedRealBalance: vi.fn(),
    executeRealOpenOnExchange,
    setRealTradeSlTpOnExchange: vi.fn(),
    saveTradeDB: vi.fn(),
    saveBalanceDB: vi.fn(),
    saveSettings: vi.fn(),
    sendTelegramMessage: vi.fn(),
    getAtomicStoreRevision: () => store.getRevision(),
    decisionStore: store,
    executeMainVirtualAutoEntry,
    executeMainRealAutoEntry,
    getLossStreakSizeDampening: () => 1,
    getWallAdjustedTp: (_symbol, _sell, _entry, target) => target
  };
  return { deps, settings, signal, executeMainVirtualAutoEntry, executeMainRealAutoEntry, executeRealOpenOnExchange, pushVirtualTrade, setVirtualBalance };
}

function expectNoTradingSideEffects(harness: ReturnType<typeof makeDeps>) {
  expect(harness.executeMainVirtualAutoEntry).not.toHaveBeenCalled();
  expect(harness.executeMainRealAutoEntry).not.toHaveBeenCalled();
  expect(harness.executeRealOpenOnExchange).not.toHaveBeenCalled();
  expect(harness.pushVirtualTrade).not.toHaveBeenCalled();
  expect(harness.setVirtualBalance).not.toHaveBeenCalled();
}

describe('early decision ledger production gates', () => {
  it('records KB and liquidity rejections without agent envelopes or zero counterfactuals', async () => {
    const kb = makeDeps({}, {}, []);
    kb.deps.getAiKnowledgeBase = () => [{
      id: 'kb-block', text: 'RSI block', filterIndicator: 'rsi', filterCondition: 'gt',
      filterValue: 0, filterAction: 'block', impact: -10
    }];
    await runAutopilotAndVirtualTradeEntry(kb.deps);
    expectNoTradingSideEffects(kb);
    let bundles = store.loadState<any>({}).decisionBundles;
    expect(bundles).toHaveLength(1);
    expect(bundles[0]).toMatchObject({ rejectionReasonCode: 'KNOWLEDGE_RULE_BLOCKED', decisionStage: 'PRE_AGENT' });
    expect(bundles[0].hunterEnvelope).toBeUndefined();
    expect(bundles[0].forwardEvaluationSeed).toBeUndefined();

    resetEarlyDecisionLedgerForTest();
    const liquidity = makeDeps({ strictLiquidityGate: true }, { rawSymbol: 'ETH/USDT', volume24h: 1000, volumeSpike: 1 });
    await runAutopilotAndVirtualTradeEntry(liquidity.deps);
    expectNoTradingSideEffects(liquidity);
    bundles = store.loadState<any>({}).decisionBundles;
    expect(bundles).toHaveLength(2);
    expect(bundles[1]).toMatchObject({ rejectionReasonCode: 'STRICT_LIQUIDITY_BLOCKED', decisionStage: 'PRE_AGENT' });
    expect(bundles[1].forwardEvaluationSeed).toBeUndefined();
  });

  it('records global capacity and leaves open positions and balance untouched', async () => {
    const trades = Array.from({ length: 6 }, (_, index) => ({ id: `open-${index}`, status: 'OPEN', side: index % 2 ? 'SHORT' : 'LONG' }));
    const harness = makeDeps({}, {}, trades);
    await runAutopilotAndVirtualTradeEntry(harness.deps);
    expectNoTradingSideEffects(harness);
    const state = store.loadState<any>({});
    expect(state.trades).toEqual([]);
    expect(state.settings.main.virtualBalance).toBe(1000);
    expect(state.decisionBundles).toHaveLength(1);
    expect(state.decisionBundles[0]).toMatchObject({
      rejectionReasonCode: 'GLOBAL_CAPACITY_REACHED', decisionStage: 'PRE_AGENT',
      executionEffects: 'NONE_NO_POSITION_NO_ORDERS_NO_BALANCE_MUTATION'
    });
  });

  it('records a rejected TradeIntent with the actual frozen sizing and exit inputs', async () => {
    const harness = makeDeps({ tradingMarketMode: 'FUTURES' }, { rsi: 101 });
    await runAutopilotAndVirtualTradeEntry(harness.deps);
    expectNoTradingSideEffects(harness);
    const bundle = store.loadState<any>({}).decisionBundles[0];
    expect(bundle).toMatchObject({
      rejectionReasonCode: 'MARKET_DATA_INCOMPLETE', decisionStage: 'PRE_EXECUTION',
      agentEvaluationEligible: false, forwardEvaluationStatus: 'PENDING'
    });
    expect(bundle.forwardEvaluationSeed).toMatchObject({
      side: 'LONG', entryPrice: expect.any(Number), amount: expect.any(Number),
      leverage: expect.any(Number), nonAgentGateApproved: false, hasDca: false
    });
    expect(bundle.forwardEvaluationSeed.stopLoss).toEqual(expect.any(Number));
    expect(bundle.forwardEvaluationSeed.takeProfit).toEqual(expect.any(Number));
    expect(bundle.hunterEnvelope.correlationId).toBe(bundle.correlationId);
    expect(bundle.bearEnvelope.correlationId).toBe(bundle.correlationId);
  });

  it('reuses one correlation context through TradeIntent, agents and canonical coordinator', async () => {
    const harness = makeDeps();
    await runAutopilotAndVirtualTradeEntry(harness.deps);
    expect(harness.executeMainVirtualAutoEntry).toHaveBeenCalledTimes(1);
    const [params, options] = harness.executeMainVirtualAutoEntry.mock.calls[0] as any[];
    const context = params.customCorrelationContext;
    expect(params.tradeIntent).toMatchObject({
      intentId: context.entryIntentId, correlationId: context.correlationId, signalId: context.signalId
    });
    expect(options.hunterDecision).toMatchObject({
      correlationId: context.correlationId, proposedTradeId: context.proposedTradeId, signalId: context.signalId
    });
    expect(options.bearDecision.correlationId).toBe(context.correlationId);
  });
});
