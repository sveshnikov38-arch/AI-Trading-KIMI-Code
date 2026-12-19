import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AtomicStateStore } from '../atomicDbSaver.ts';
import {
  clearEarlyDecisionEpisode,
  createEarlyDecisionContext,
  recordEarlyDecisionRejection,
  resetEarlyDecisionLedgerForTest
} from './preAgentDecisionLedger.ts';

const BASE = Date.UTC(2026, 0, 1);
let tempDir = '';
let store: AtomicStateStore;

function context(isReal = false, timestamp = BASE) {
  return createEarlyDecisionContext({
    currentSig: { id: 'signal-1' },
    symbol: 'BTC/USDT',
    isReal,
    settings: { activeStrategy: 'CANONICAL_QUANT_SCALP_V2' },
    stateRevision: 7,
    timestamp
  });
}

beforeEach(() => {
  resetEarlyDecisionLedgerForTest();
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'early-decision-ledger-'));
  store = new AtomicStateStore(path.join(tempDir, 'database.json'));
  store.writeDirect({
    trades: [{ id: 'existing-open', status: 'OPEN' }],
    settings: { main: { virtualBalance: 150 } },
    decisionBundles: []
  });
});

afterEach(() => {
  resetEarlyDecisionLedgerForTest();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('preAgentDecisionLedger', () => {
  it('persists an observation-only rejection without agents, fabricated seed, trades or balance mutations', async () => {
    const result = await recordEarlyDecisionRejection({
      store,
      context: context(),
      currentSig: {
        id: 'signal-1', price: 100, apiKey: 'MUST_NOT_LEAK',
        exchangeApiConfig: { secret: 'MUST_NOT_LEAK_EITHER' }
      },
      symbol: 'BTC/USDT', side: 'LONG', isReal: false,
      stage: 'PRE_AGENT', reasonCode: 'KNOWLEDGE_RULE_BLOCKED', reason: 'Blocked by test rule',
      settings: { tradingMarketMode: 'FUTURES' }, price: 100,
      gateDiagnostics: { knowledgeBasePassed: false }
    });

    expect(result).toMatchObject({ recorded: true, persisted: true, duplicate: false });
    const state = store.loadState<any>({});
    expect(state.trades).toEqual([{ id: 'existing-open', status: 'OPEN' }]);
    expect(state.settings.main.virtualBalance).toBe(150);
    expect(state.decisionBundles).toHaveLength(1);
    const bundle = state.decisionBundles[0];
    expect(bundle).toMatchObject({
      verdict: 'REJECT', decisionStage: 'PRE_AGENT', rejectionStage: 'PRE_AGENT',
      rejectionReasonCode: 'KNOWLEDGE_RULE_BLOCKED', agentEvaluationEligible: false,
      lifecycleStatus: 'REJECTED',
      executionEffects: 'NONE_NO_POSITION_NO_ORDERS_NO_BALANCE_MUTATION'
    });
    expect(bundle.hunterEnvelope).toBeUndefined();
    expect(bundle.bearEnvelope).toBeUndefined();
    expect(bundle.forwardEvaluationSeed).toBeUndefined();
    expect(JSON.stringify(bundle)).not.toContain('MUST_NOT_LEAK');
  });

  it('deduplicates the same episode, admits a changed reason, and supports explicit episode clearing', async () => {
    const params = {
      store, currentSig: { id: 'signal-1', price: 100 }, symbol: 'BTC/USDT',
      side: 'LONG' as const, isReal: false, stage: 'PRE_AGENT' as const,
      reasonCode: 'VIRTUAL_TOTAL_CAPACITY_REACHED', reason: 'Capacity reached',
      settings: {}, price: 100
    };
    expect((await recordEarlyDecisionRejection({ ...params, context: context() })).recorded).toBe(true);
    expect((await recordEarlyDecisionRejection({ ...params, context: context(false, BASE + 1000) })).duplicate).toBe(true);
    expect((await recordEarlyDecisionRejection({
      ...params, context: context(false, BASE + 2000), reasonCode: 'VIRTUAL_EXECUTION_LOCK_ACTIVE'
    })).recorded).toBe(true);
    expect(store.loadState<any>({}).decisionBundles).toHaveLength(2);

    clearEarlyDecisionEpisode(store, 'BTC/USDT', 'LONG', false);
    expect((await recordEarlyDecisionRejection({ ...params, context: context(false, BASE + 3000) })).recorded).toBe(true);
    expect(store.loadState<any>({}).decisionBundles).toHaveLength(3);
  });

  it('freezes known production sizing and exits, while DCA remains explicitly unsupported', async () => {
    const result = await recordEarlyDecisionRejection({
      store, context: context(), currentSig: { id: 'signal-1' }, symbol: 'BTC/USDT',
      side: 'SHORT', isReal: false, marketType: 'FUTURES', stage: 'PRE_EXECUTION',
      reasonCode: 'SPOT_SHORT_UNSUPPORTED', reason: 'Intent rejected',
      settings: { tradingMarketMode: 'SPOT', isDcaEnabled: true },
      price: 100, amount: 20, leverage: 3, stopLoss: 105, takeProfit: 90,
      tpStages: [{ price: 95, closeRatio: 0.5 }], gridOrders: [{ price: 102, amount: 4 }]
    });
    expect(result.persisted).toBe(true);
    const bundle = store.loadState<any>({}).decisionBundles[0];
    expect(bundle.forwardEvaluationSeed).toMatchObject({
      side: 'SHORT', entryPrice: 100, amount: 20, leverage: 3,
      stopLoss: 105, takeProfit: 90, hasDca: true, nonAgentGateApproved: false
    });
    expect(bundle.forwardEvaluationStatus).toBe('UNSUPPORTED');
    expect(bundle.forwardEvaluationErrorCode).toBe('DCA_FORWARD_MODEL_NOT_SUPPORTED');
  });

  it('does not mark a failed persistence attempt as durable or deduplicated', async () => {
    const failingStore = {
      getFilePath: () => path.join(tempDir, 'failing.json'),
      getRevision: () => 0,
      saveState: async () => { throw new Error('DISK_FULL'); }
    } as unknown as AtomicStateStore;
    const params = {
      store: failingStore, currentSig: { id: 'signal-1' }, symbol: 'BTC/USDT',
      side: 'LONG' as const, isReal: false, stage: 'PRE_AGENT' as const,
      reasonCode: 'TEST_PERSISTENCE_FAILURE', reason: 'Observation only', settings: {}
    };
    const first = await recordEarlyDecisionRejection({ ...params, context: context() });
    const second = await recordEarlyDecisionRejection({ ...params, context: context(false, BASE + 1000) });
    expect(first).toMatchObject({ recorded: false, persisted: false, duplicate: false, error: 'DISK_FULL' });
    expect(second).toMatchObject({ recorded: false, persisted: false, duplicate: false, error: 'DISK_FULL' });
  });
});
