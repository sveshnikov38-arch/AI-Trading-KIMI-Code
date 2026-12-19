import { describe, it, expect, vi } from 'vitest';
import { ScannerWorkerManager, ScannerWorkerManagerContext } from './scannerWorkerManager.ts';

describe('scannerWorkerManager', () => {
  it('correctly handles SYNC_STATE payload from worker thread', () => {
    const globalTrueOhlcv: Record<string, any> = {};
    const orderBookImbalance: Record<string, any> = {};
    const globalOrderBookHistory: Record<string, any> = {};
    const globalCcxtTickers: Record<string, any> = {};
    const apiHealth: Record<string, any> = {};
    const globalWhales: Record<string, any> = {};
    const globalPumps = new Set<string>();
    const globalCvd: Record<string, any> = {};
    const globalAtr: Record<string, any> = {};
    const globalAiCommitteeCache: Record<string, any> = {};
    let cachedSignals: any = null;
    let emitCount = 0;

    const ctx: ScannerWorkerManagerContext = {
      isMainThread: true,
      getGlobalSettings: () => ({}),
      getVirtualTrades: () => [],
      getAiKnowledgeBase: () => [],
      getGlobalTrueOhlcv: () => globalTrueOhlcv,
      getOrderBookImbalance: () => orderBookImbalance,
      getGlobalOrderBookHistory: () => globalOrderBookHistory,
      getGlobalCcxtTickers: () => globalCcxtTickers,
      getApiHealth: () => apiHealth,
      getGlobalWhales: () => globalWhales,
      getGlobalPumps: () => globalPumps,
      getGlobalCvd: () => globalCvd,
      getGlobalAtr: () => globalAtr,
      getCacheSignals: () => cachedSignals,
      setCacheSignals: (sig) => { cachedSignals = sig; },
      getGlobalAiCommitteeCache: () => globalAiCommitteeCache,
      emitSignalsUpdated: () => { emitCount++; },
      runAiGeneration: vi.fn().mockResolvedValue('OK')
    };

    const manager = new ScannerWorkerManager(ctx);
    const mockWorker: any = { postMessage: vi.fn() };

    manager.handleWorkerMessage({
      type: 'SYNC_STATE',
      revision: 1,
      emittedAt: 1000,
      payload: {
        GLOBAL_TRUE_OHLCV: { 'BTCUSDT': [{ open: 60000 }] },
        API_HEALTH: {
          weex: { latency: 120, status: 'degraded', lastCheck: 900, lastSuccessfulSyncAt: 500 }
        },
        GLOBAL_PUMPS: ['BTCUSDT-12345'],
        CACHE_SIGNALS: { data: [{ symbol: 'BTCUSDT' }] },
        GLOBAL_AI_COMMITTEE_CACHE: { 'BTCUSDT': { score: 90 } }
      }
    }, mockWorker);

    expect(globalTrueOhlcv['BTCUSDT']).toBeDefined();
    expect(apiHealth.weex).toEqual({
      latency: 120,
      status: 'degraded',
      lastCheck: 900,
      lastSuccessfulSyncAt: 500
    });
    expect(globalPumps.has('BTCUSDT-12345')).toBe(true);
    expect(cachedSignals.data.length).toBe(1);
    expect(globalAiCommitteeCache['BTCUSDT'].score).toBe(90);
    expect(emitCount).toBe(1);
  });

  it('correctly dispatches RUN_AI_GENERATION to AI generator and responds back to worker', async () => {
    const aiGenSpy = vi.fn().mockResolvedValue('AI Response text');
    const postMessageSpy = vi.fn();
    const mockWorker: any = { postMessage: postMessageSpy };

    const ctx: ScannerWorkerManagerContext = {
      isMainThread: true,
      getGlobalSettings: () => ({}),
      getVirtualTrades: () => [],
      getAiKnowledgeBase: () => [],
      getGlobalTrueOhlcv: () => ({}),
      getOrderBookImbalance: () => ({}),
      getGlobalOrderBookHistory: () => ({}),
      getGlobalCcxtTickers: () => ({}),
      getApiHealth: () => ({}),
      getGlobalWhales: () => ({}),
      getGlobalPumps: () => new Set(),
      getGlobalCvd: () => ({}),
      getGlobalAtr: () => ({}),
      getCacheSignals: () => null,
      setCacheSignals: () => {},
      getGlobalAiCommitteeCache: () => ({}),
      emitSignalsUpdated: () => {},
      runAiGeneration: aiGenSpy
    };

    const manager = new ScannerWorkerManager(ctx);

    manager.handleWorkerMessage({
      type: 'RUN_AI_GENERATION',
      payload: { id: 'task-1', params: { prompt: 'Analyze' } }
    }, mockWorker);

    expect(aiGenSpy).toHaveBeenCalledWith({ prompt: 'Analyze' });
    await Promise.resolve();

    expect(postMessageSpy).toHaveBeenCalledWith({
      type: 'AI_GENERATION_RESPONSE',
      payload: { id: 'task-1', result: 'AI Response text' }
    });
  });
});


describe('scannerWorkerManager - monotonic snapshots and worker identity', () => {
  function createHarness() {
    const globalTrueOhlcv: Record<string, any> = {};
    const globalPumps = new Set<string>();
    let cachedSignals: any = null;
    let emitCount = 0;
    const ctx: ScannerWorkerManagerContext = {
      isMainThread: true,
      getGlobalSettings: () => ({}),
      getVirtualTrades: () => [],
      getAiKnowledgeBase: () => [],
      getGlobalTrueOhlcv: () => globalTrueOhlcv,
      getOrderBookImbalance: () => ({}),
      getGlobalOrderBookHistory: () => ({}),
      getGlobalCcxtTickers: () => ({}),
      getApiHealth: () => ({}),
      getGlobalWhales: () => ({}),
      getGlobalPumps: () => globalPumps,
      getGlobalCvd: () => ({}),
      getGlobalAtr: () => ({}),
      getCacheSignals: () => cachedSignals,
      setCacheSignals: (signals) => { cachedSignals = signals; },
      getGlobalAiCommitteeCache: () => ({}),
      emitSignalsUpdated: () => { emitCount++; },
      runAiGeneration: vi.fn().mockResolvedValue('OK')
    };
    return {
      manager: new ScannerWorkerManager(ctx),
      globalTrueOhlcv,
      globalPumps,
      getCachedSignals: () => cachedSignals,
      getEmitCount: () => emitCount
    };
  }

  const marketMessage = (revision: number, emittedAt: number, symbol: string) => ({
    type: 'SYNC_STATE',
    revision,
    emittedAt,
    payload: {
      GLOBAL_TRUE_OHLCV: { [symbol]: [{ open: 60000 + revision }] },
      GLOBAL_PUMPS: [`${symbol}-${revision}`],
      CACHE_SIGNALS: { data: [{ symbol, revision }] },
      GLOBAL_AI_COMMITTEE_CACHE: { [symbol]: { revision } }
    }
  });

  it('rejects stale and out-of-order market snapshots without mutating state', () => {
    const harness = createHarness();
    const worker: any = { postMessage: vi.fn() };

    harness.manager.handleWorkerMessage(marketMessage(2, 2000, 'BTCUSDT'), worker);
    harness.manager.handleWorkerMessage(marketMessage(2, 2100, 'ETHUSDT'), worker);
    harness.manager.handleWorkerMessage(marketMessage(3, 1999, 'SOLUSDT'), worker);

    expect(harness.globalTrueOhlcv.BTCUSDT).toBeDefined();
    expect(harness.globalTrueOhlcv.ETHUSDT).toBeUndefined();
    expect(harness.globalTrueOhlcv.SOLUSDT).toBeUndefined();
    expect(harness.getCachedSignals().data[0].symbol).toBe('BTCUSDT');
    expect(harness.getEmitCount()).toBe(1);
  });

  it('ignores a replaced worker even when its message has a newer revision', () => {
    const harness = createHarness();
    const replacedWorker: any = { postMessage: vi.fn() };
    const activeWorker: any = { postMessage: vi.fn() };
    (harness.manager as any).activeScannerWorker = activeWorker;

    harness.manager.handleWorkerMessage(marketMessage(100, 10000, 'ETHUSDT'), replacedWorker);
    expect(harness.getCachedSignals()).toBeNull();
    expect(harness.globalTrueOhlcv.ETHUSDT).toBeUndefined();

    harness.manager.handleWorkerMessage(marketMessage(1, 1000, 'BTCUSDT'), activeWorker);
    expect(harness.getCachedSignals().data[0].symbol).toBe('BTCUSDT');
    expect(harness.globalTrueOhlcv.BTCUSDT).toBeDefined();
  });
});
