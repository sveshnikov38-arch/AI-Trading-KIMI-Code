import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { AtomicStateStore } from '../atomicDbSaver.ts';
import {
  AgentForwardEvaluationService,
  buildForwardEvaluationSeed,
  isValidForwardEvaluationSeed,
  mergeAgentForwardDecisionSnapshots,
  selectDurableDecisionBundlesForEvidence,
  prepareForwardCandles,
  simulateForwardPolicyOutcome,
  type AgentForwardEvaluationSeed
} from './agentForwardEvaluationService.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const BASE = Date.UTC(2026, 0, 1);
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeSeed(options: { dca?: boolean; entryPrice?: number } = {}): AgentForwardEvaluationSeed {
  const seed = buildForwardEvaluationSeed({
    correlationId: 'corr-seed',
    decisionTime: BASE,
    symbol: 'BTC/USDT',
    isReal: false,
    marketType: 'FUTURES',
    side: 'LONG',
    entryPrice: options.entryPrice ?? 100,
    amount: 1,
    leverage: 1,
    stopLoss: 95,
    takeProfit: 110,
    tpStages: [],
    gridOrders: options.dca ? [{ amount: 1 }] : [],
    nonAgentGateApproved: true,
    exitLogicVersion: 2
  }, {
    maxLifetimeHours: 1,
    enableTrailingStop: false,
    enableStagnationTimeout: false,
    allowEmergencyMaxLifetime: true,
    costModel: { feeRatePerSide: 0.0006, slippageRoundTrip: 0.0004, version: 2 },
    apiKey: 'marker-a',
    apiSecret: 'marker-b',
    passphrase: 'marker-c'
  });
  if (!seed) throw new Error('Expected valid forward seed');
  return seed;
}

function flatCandles(): number[][] {
  return Array.from({ length: 59 }, (_, index) => {
    const openTime = BASE + (index + 1) * MINUTE;
    return [openTime, 100, 100.2, 99.8, 100];
  });
}

function makeBundle(seed: AgentForwardEvaluationSeed, rejected = false): any {
  const common = {
    correlationId: 'corr-seed',
    signalId: 'signal-seed',
    proposedTradeId: 'proposed-seed',
    strategyId: 'strategy-a',
    strategyVersion: '1.0.0',
    confidence: 80,
    decisionSource: 'RULE_ENGINE',
    rationale: 'synthetic decision',
    createdAt: seed.decisionTime,
    status: 'OK'
  };
  return {
    correlationId: 'corr-seed',
    signalId: 'signal-seed',
    proposedTradeId: 'proposed-seed',
    strategyId: 'strategy-a',
    strategyVersion: '1.0.0',
    timestamp: seed.decisionTime,
    verdict: rejected ? 'VETO' : 'APPROVE',
    tradeIntent: { isReal: false },
    hunterEnvelope: {
      ...common,
      decisionId: 'hunter-seed',
      agentName: 'HUNTER',
      action: 'APPROVE',
      approved: true
    },
    bearEnvelope: {
      ...common,
      decisionId: 'bear-seed',
      agentName: 'BEAR',
      action: rejected ? 'REJECT' : 'APPROVE',
      approved: !rejected
    },
    committeeEnvelope: {
      ...common,
      decisionId: 'committee-seed',
      agentName: 'COMMITTEE',
      action: rejected ? 'REJECT' : 'APPROVE',
      approved: !rejected,
      decisionSource: 'COMMITTEE',
      agentDecisionIds: ['hunter-seed', 'bear-seed']
    },
    forwardEvaluationSeed: seed,
    forwardEvaluationStatus: seed.hasDca ? 'UNSUPPORTED' : 'PENDING'
  };
}

function makeFileStore(name: string, initialState?: any): AtomicStateStore {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-forward-test-'));
  tempDirs.push(directory);
  const store = new AtomicStateStore(path.join(directory, name));
  if (initialState) store.writeDirect(initialState);
  return store;
}

describe('agentForwardEvaluationService seed and simulation', () => {
  it('freezes a fingerprinted whitelist without credentials or arbitrary TP fields', () => {
    const seed = buildForwardEvaluationSeed({
      correlationId: 'corr-safe',
      decisionTime: BASE,
      symbol: 'BTC/USDT',
      isReal: false,
      marketType: 'FUTURES',
      side: 'LONG',
      entryPrice: 100,
      amount: 1,
      leverage: 2,
      tpStages: [{ targetPrice: 105, closeRatio: 1, providerSecret: 'synthetic-forward-marker-d' }],
      nonAgentGateApproved: true
    }, {
      apiKey: 'marker-a',
      apiSecret: 'marker-b',
      passphrase: 'marker-c',
      costModel: { feeRatePerSide: 0.0006, slippageRoundTrip: 0.0004, version: 2 }
    });
    expect(seed).not.toBeNull();
    expect(isValidForwardEvaluationSeed(seed)).toBe(true);
    const serialized = JSON.stringify(seed);
    expect(serialized).not.toContain('MUST_NOT_LEAK');
    expect(seed?.tpStages?.[0]).toEqual({ targetPrice: 105, closeRatio: 1 });

    const tampered = { ...seed!, entryPrice: seed!.entryPrice + 1 };
    expect(isValidForwardEvaluationSeed(tampered)).toBe(false);
    expect(buildForwardEvaluationSeed({
      correlationId: 'bad-cost', decisionTime: BASE, symbol: 'BTC/USDT', isReal: false,
      side: 'LONG', entryPrice: 100, amount: 1, leverage: 1, nonAgentGateApproved: true
    }, { costModel: { version: 0 } })).toBeNull();
  });

  it('uses adverse price first when SL and TP occur inside one candle', () => {
    const seed = makeSeed();
    const prepared = prepareForwardCandles(seed, [
      ...Array.from({ length: 58 }, (_, index) => [BASE + (index + 1) * MINUTE, 100, 100, 100, 100]),
      [BASE + 59 * MINUTE, 100, 111, 94, 108]
    ], '1m', BASE + HOUR + MINUTE, true);
    expect(prepared).not.toBeNull();
    const outcome = simulateForwardPolicyOutcome(seed, 'WITHOUT_AGENTS', prepared!);
    expect(outcome.reasonCode).toBe('STOP_LOSS');
    expect(outcome.closePrice).toBe(95);
    expect(outcome.netPnlUsd).toBeCloseTo(-0.0516, 6);
  });

  it('executes a final Multi-TP stage at its own target instead of the primary TP', () => {
    const base = makeSeed();
    const seed = buildForwardEvaluationSeed({
      correlationId: 'corr-multi', decisionTime: BASE, symbol: 'BTC/USDT', isReal: false,
      marketType: 'FUTURES', side: 'LONG', entryPrice: 100, amount: 1, leverage: 1,
      stopLoss: 90, takeProfit: 150, tpStages: [{ targetPrice: 105, closeRatio: 1 }],
      nonAgentGateApproved: true, exitLogicVersion: 2
    }, { maxLifetimeHours: 1, enableTrailingStop: false, enableStagnationTimeout: false });
    expect(seed).not.toBeNull();
    const prepared = prepareForwardCandles(seed!, [
      ...Array.from({ length: 58 }, (_, index) => [BASE + (index + 1) * MINUTE, 100, 100, 100, 100]),
      [BASE + 59 * MINUTE, 100, 106, 99, 104]
    ], '1m', BASE + HOUR + MINUTE, true);
    const outcome = simulateForwardPolicyOutcome(seed!, 'WITHOUT_AGENTS', prepared!);
    expect(outcome.reasonCode).toBe('TAKE_PROFIT');
    expect(outcome.closePrice).toBe(105);
    expect(base.entryPrice).toBe(100);
  });

  it('models grid DCA through the shared production replay with a weighted entry', () => {
    const seed = buildForwardEvaluationSeed({
      correlationId: 'corr-dca', decisionTime: BASE, symbol: 'BTC/USDT', isReal: false,
      marketType: 'FUTURES', side: 'LONG', entryPrice: 100, amount: 1, leverage: 1,
      stopLoss: 90, takeProfit: 110, tpStages: [],
      gridOrders: [{ price: 98, amount: 1 }],
      nonAgentGateApproved: true, exitLogicVersion: 2
    }, { maxLifetimeHours: 1, enableTrailingStop: false, enableStagnationTimeout: false });
    expect(seed).not.toBeNull();
    expect(seed?.hasDca).toBe(true);
    expect(seed?.gridOrders).toEqual([{ price: 98, amount: 1 }]);

    const candles = [
      [BASE + MINUTE, 100, 100, 97, 99],
      ...Array.from({ length: 58 }, (_, index) => [BASE + (index + 2) * MINUTE, 100, 110, 99, 110])
    ];
    const prepared = prepareForwardCandles(seed!, candles, '1m', BASE + HOUR + MINUTE, true);
    const outcome = simulateForwardPolicyOutcome(seed!, 'WITHOUT_AGENTS', prepared!);

    expect(outcome.kind).toBe('SIMULATED_CLOSED_OHLCV');
    expect(outcome.entryPrice).toBe(100);
    expect(outcome.weightedEntryPrice).toBeCloseTo(98.98989899, 6);
    expect(outcome.closePrice).toBe(110);
    expect(outcome.eventCount).toBeGreaterThanOrEqual(3);
    expect(outcome.netPnlUsd).toBeGreaterThan(0);
    expect(Number.isFinite(outcome.netPnlUsd)).toBe(true);
  });

  it('rejects missing or gapped coverage instead of manufacturing a numeric result', () => {
    const seed = makeSeed();
    const gapped = flatCandles().filter((_, index) => index % 2 === 0);
    expect(prepareForwardCandles(seed, gapped, '1m', BASE + HOUR + MINUTE, true)).toBeNull();
    expect(prepareForwardCandles(
      seed,
      flatCandles().filter((_, index) => index !== 20),
      '1m',
      BASE + HOUR + MINUTE,
      true
    )).toBeNull();
    expect(prepareForwardCandles(seed, flatCandles(), '1m', BASE + HOUR - 1, true)).toBeNull();
    expect(prepareForwardCandles(seed, flatCandles(), '1m', BASE + HOUR + MINUTE, false)).toBeNull();
  });
});

describe('agentForwardEvaluationService durable observation-only evaluation', () => {
  it('evaluates accepted and rejected decisions with all-or-nothing variants and no trading mutations', async () => {
    const acceptedSeed = makeSeed();
    const rejectedSeed = buildForwardEvaluationSeed({
      correlationId: 'corr-rejected', decisionTime: BASE, symbol: 'BTC/USDT', isReal: false,
      marketType: 'FUTURES', side: 'LONG', entryPrice: 100, amount: 1, leverage: 1,
      stopLoss: 95, takeProfit: 110, nonAgentGateApproved: true, exitLogicVersion: 2
    }, { maxLifetimeHours: 1, enableTrailingStop: false, enableStagnationTimeout: false });
    const rejected = makeBundle(rejectedSeed!, true);
    rejected.correlationId = 'corr-rejected';
    rejected.hunterEnvelope.correlationId = 'corr-rejected';
    rejected.bearEnvelope.correlationId = 'corr-rejected';
    rejected.committeeEnvelope.correlationId = 'corr-rejected';
    rejected.forwardEvaluationSeed = rejectedSeed;
    const accepted = makeBundle(acceptedSeed, false);
    const journalStore = makeFileStore('journal.json');
    const tradingStore = makeFileStore('database.json', {
      decisionBundles: [accepted, rejected],
      trades: [{ id: 'existing', pnl: 12 }],
      orders: [{ id: 'existing-order' }],
      paperBalance: 150
    });
    const service = new AgentForwardEvaluationService({
      journalStore,
      tradingStore,
      getExchange: () => ({}),
      fetchCandles: async () => ({ ok: true, complete: true, timeframe: '1m', candles: flatCandles() })
    });

    const result = await service.runOnce([accepted, rejected], BASE + HOUR + MINUTE);
    expect(result).toMatchObject({ ingested: 2, evaluated: 2, completed: 2, failed: 0, mirrored: 2 });
    const records = service.getRecords();
    expect(records.every(record => record.status === 'COMPLETE')).toBe(true);
    for (const record of records) {
      expect(Object.keys(record.agentAblationOutcomes?.outcomes || {}).sort()).toEqual([
        'WITHOUT_AGENTS', 'WITHOUT_BEAR', 'WITHOUT_HUNTER'
      ]);
    }
    const rejectedRecord = records.find(record => record.correlationId === 'corr-rejected')!;
    expect(rejectedRecord.agentAblationOutcomes?.details.WITHOUT_HUNTER).toMatchObject({
      kind: 'NO_TRADE_BY_VARIANT', netPnlUsd: 0
    });
    expect(rejectedRecord.agentAblationOutcomes?.details.WITHOUT_BEAR.kind).toBe('SIMULATED_CLOSED_OHLCV');
    expect(rejectedRecord.agentAblationOutcomes?.details.WITHOUT_AGENTS.kind).toBe('SIMULATED_CLOSED_OHLCV');

    const state = tradingStore.loadState<any>({});
    expect(state.trades).toEqual([{ id: 'existing', pnl: 12 }]);
    expect(state.orders).toEqual([{ id: 'existing-order' }]);
    expect(state.paperBalance).toBe(150);
    const revision = tradingStore.getRevision();
    const second = await service.runOnce([accepted, rejected], BASE + HOUR + MINUTE);
    expect(second.evaluated).toBe(0);
    expect(tradingStore.getRevision()).toBe(revision);
  });

  it('evaluates DCA records through the shared production replay', async () => {
    const seed = makeSeed({ dca: true });
    const bundle = makeBundle(seed);
    bundle.forwardEvaluationStatus = 'PENDING';
    let fetches = 0;
    const service = new AgentForwardEvaluationService({
      journalStore: makeFileStore('journal.json'),
      getExchange: () => ({}),
      fetchCandles: async () => {
        fetches++;
        return { ok: true, complete: true, timeframe: '1m', candles: flatCandles() };
      }
    });
    const result = await service.runOnce([bundle], BASE + HOUR + MINUTE);
    expect(result.skippedUnsupported).toBe(0);
    expect(result.completed).toBe(1);
    expect(fetches).toBe(1);
    expect(service.getRecords()[0]).toMatchObject({ status: 'COMPLETE' });
    expect(service.getRecords()[0].agentAblationOutcomes).toBeDefined();
  });

  it('keeps completed evidence when the analytical mirror fails', async () => {
    const seed = makeSeed();
    const bundle = makeBundle(seed);
    const service = new AgentForwardEvaluationService({
      journalStore: makeFileStore('journal.json'),
      tradingStore: { runTransaction: async () => { throw new Error('MIRROR_FAILED'); } } as any,
      getExchange: () => ({}),
      fetchCandles: async () => ({ ok: true, complete: true, timeframe: '1m', candles: flatCandles() })
    });
    const result = await service.runOnce([bundle], BASE + HOUR + MINUTE);
    expect(result.completed).toBe(1);
    expect(result.mirrored).toBe(0);
    expect(service.getRecords()[0].status).toBe('COMPLETE');
    expect(service.getRecords()[0].agentAblationOutcomes).toBeDefined();
  });

  it('invalidates outcomes on a valid but different frozen seed fingerprint', async () => {
    const seed = makeSeed();
    const bundle = makeBundle(seed);
    const service = new AgentForwardEvaluationService({
      journalStore: makeFileStore('journal.json'),
      getExchange: () => ({}),
      fetchCandles: async () => ({ ok: true, complete: true, timeframe: '1m', candles: flatCandles() })
    });
    await service.runOnce([bundle], BASE + HOUR + MINUTE);
    const changedSeed = makeSeed({ entryPrice: 101 });
    const changed = makeBundle(changedSeed);
    const result = await service.runOnce([changed], BASE + 2 * HOUR);
    expect(result.ingested).toBe(1);
    expect(service.getRecords()[0].status).toBe('CONFLICT');
    expect(service.getRecords()[0].lastErrorCode).toBe('SEED_FINGERPRINT_CONFLICT');
    expect(service.getRecords()[0].agentAblationOutcomes).toBeUndefined();
  });

  it('fails closed after repeated incomplete candles and never fills missing PnL with zero', async () => {
    const seed = makeSeed();
    const bundle = makeBundle(seed);
    const service = new AgentForwardEvaluationService({
      journalStore: makeFileStore('journal.json'),
      getExchange: () => ({}),
      fetchCandles: async () => ({ ok: true, complete: true, timeframe: '1m', candles: [] })
    });
    for (let attempt = 0; attempt < 3; attempt++) {
      await service.runOnce([bundle], BASE + HOUR + MINUTE);
    }
    expect(service.getRecords()[0].status).toBe('FAILED');
    expect(service.getRecords()[0].agentAblationOutcomes).toBeUndefined();
  });
});

describe('agentForwardEvaluationService snapshot merge', () => {
  it('prefers fresh durable decisions over a stale main-thread evidence cache', () => {
    const cached = [{ correlationId: 'stale-cached-decision' }];
    const durable = [{ correlationId: 'fresh-durable-decision' }];

    expect(selectDurableDecisionBundlesForEvidence(cached, { decisionBundles: durable })).toBe(durable);
    expect(selectDurableDecisionBundlesForEvidence(cached, {})).toBe(cached);
    expect(selectDurableDecisionBundlesForEvidence(undefined, null)).toEqual([]);
  });

  it('retains durable outcomes only for the same seed and marks fingerprint conflicts', () => {
    const seed = makeSeed();
    const snapshot = {
      ...makeBundle(seed),
      forwardEvaluationStatus: 'COMPLETE',
      agentAblationOutcomes: { outcomes: { WITHOUT_AGENTS: 1 } }
    };
    const retained = mergeAgentForwardDecisionSnapshots([
      { ...makeBundle(seed), forwardEvaluationStatus: 'PENDING' }
    ], [snapshot]);
    expect(retained[0].forwardEvaluationStatus).toBe('COMPLETE');
    expect(retained[0].agentAblationOutcomes).toEqual(snapshot.agentAblationOutcomes);

    const changedSeed = makeSeed({ entryPrice: 101 });
    const conflict = mergeAgentForwardDecisionSnapshots([makeBundle(changedSeed)], [snapshot]);
    expect(conflict[0].forwardEvaluationStatus).toBe('CONFLICT');
    expect(conflict[0].agentAblationOutcomes).toBeUndefined();

    const outcomeConflict = mergeAgentForwardDecisionSnapshots([{
      ...makeBundle(seed),
      forwardEvaluationStatus: 'COMPLETE',
      agentAblationOutcomes: { outcomes: { WITHOUT_AGENTS: 2 } }
    }], [snapshot]);
    expect(outcomeConflict[0].forwardEvaluationStatus).toBe('CONFLICT');
    expect(outcomeConflict[0].agentAblationOutcomes).toBeUndefined();
  });
});
