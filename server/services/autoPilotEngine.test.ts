import { describe, it, expect, vi, beforeEach } from 'vitest';
import { buildBalancedCandidateQueue, runAutopilotAndVirtualTradeEntry, type AutoPilotEngineDependencies } from './autoPilotEngine.ts';
import { clearOtePendingCandidates, getOtePendingCandidates } from './oteVirtualQueue.ts';
import { getFunnelData, resetFunnelForTest } from './funnelCounters.ts';

describe('AutoPilotEngine: Queue Balancing & Non-Monopolization Regression Tests', () => {
  describe('1. buildBalancedCandidateQueue', () => {
    it('interleaves LONG and SHORT candidates, preventing high aiScore from monopolizing queue slots', () => {
      const mockSignals = [
        { rawSymbol: 'BTC/USDT', signal: 'LONG', aiScore: 98 },
        { rawSymbol: 'ETH/USDT', signal: 'LONG', aiScore: 95 },
        { rawSymbol: 'SOL/USDT', signal: 'LONG', aiScore: 92 },
        { rawSymbol: 'BNB/USDT', signal: 'LONG', aiScore: 89 },
        { rawSymbol: 'XRP/USDT', signal: 'SHORT', aiScore: 82 },
        { rawSymbol: 'DOGE/USDT', signal: 'SHORT', aiScore: 80 },
        { rawSymbol: 'ADA/USDT', signal: 'SHORT', aiScore: 78 }
      ];

      const queue = buildBalancedCandidateQueue(mockSignals, {
        allowedTradingDirections: 'BOTH',
        activeLongCount: 0,
        activeShortCount: 0
      });

      // Assert alternating pattern: index 0 is top LONG, index 1 is top SHORT
      expect(queue[0].signal).toBe('LONG');
      expect(queue[0].rawSymbol).toBe('BTC/USDT');
      expect(queue[0].aiScore).toBe(98);

      expect(queue[1].signal).toBe('SHORT');
      expect(queue[1].rawSymbol).toBe('XRP/USDT');
      expect(queue[1].aiScore).toBe(82);

      expect(queue[2].signal).toBe('LONG');
      expect(queue[2].rawSymbol).toBe('ETH/USDT');
      expect(queue[2].aiScore).toBe(95);

      expect(queue[3].signal).toBe('SHORT');
      expect(queue[3].rawSymbol).toBe('DOGE/USDT');
      expect(queue[3].aiScore).toBe(80);
    });

    it('prioritizes SHORT candidates at position 0 when open positions are skewed toward LONG', () => {
      const mockSignals = [
        { rawSymbol: 'BTC/USDT', signal: 'LONG', aiScore: 99 },
        { rawSymbol: 'ETH/USDT', signal: 'SHORT', aiScore: 85 }
      ];

      // Existing active trades: 3 LONG, 0 SHORT
      const queue = buildBalancedCandidateQueue(mockSignals, {
        allowedTradingDirections: 'BOTH',
        activeLongCount: 3,
        activeShortCount: 0
      });

      // Deficit side (SHORT) must be evaluated first
      expect(queue[0].signal).toBe('SHORT');
      expect(queue[0].rawSymbol).toBe('ETH/USDT');
      expect(queue[1].signal).toBe('LONG');
      expect(queue[1].rawSymbol).toBe('BTC/USDT');
    });

    it('respects directional policy: LONG_ONLY drops SHORTs, SHORT_ONLY drops LONGs', () => {
      const mockSignals = [
        { rawSymbol: 'BTC/USDT', signal: 'LONG', aiScore: 95 },
        { rawSymbol: 'ETH/USDT', signal: 'SHORT', aiScore: 85 }
      ];

      const longOnlyQueue = buildBalancedCandidateQueue(mockSignals, {
        allowedTradingDirections: 'LONG_ONLY'
      });
      expect(longOnlyQueue.every(s => s.signal === 'LONG')).toBe(true);
      expect(longOnlyQueue.length).toBe(1);

      const shortOnlyQueue = buildBalancedCandidateQueue(mockSignals, {
        allowedTradingDirections: 'SHORT_ONLY'
      });
      expect(shortOnlyQueue.every(s => s.signal === 'SHORT')).toBe(true);
      expect(shortOnlyQueue.length).toBe(1);
    });

    it('handles empty or single-direction candidate arrays gracefully', () => {
      expect(buildBalancedCandidateQueue([])).toEqual([]);
      expect(buildBalancedCandidateQueue(null as any)).toEqual([]);

      const allLongs = [
        { rawSymbol: 'BTC/USDT', signal: 'LONG', aiScore: 90 },
        { rawSymbol: 'ETH/USDT', signal: 'LONG', aiScore: 88 }
      ];
      const queue = buildBalancedCandidateQueue(allLongs);
      expect(queue.length).toBe(2);
      expect(queue[0].rawSymbol).toBe('BTC/USDT');
    });
  });

  describe('2. runAutopilotAndVirtualTradeEntry (Full Execution Pipeline)', () => {
    function createMockAutopilotDeps(overrides: Partial<AutoPilotEngineDependencies> = {}): {
      deps: AutoPilotEngineDependencies;
      pushedTrades: any[];
    } {
      const pushedTrades: any[] = [];
      const defaultSettings: any = {
        isAutopilotEnabled: true,
        tradingMode: 'virtual',
        tradingExecutionMode: 'auto',
        autopilotAggressiveness: 'aggressive',
        allowedTradingDirections: 'BOTH',
        maxActivePositionsVirtual: 6,
        maxSameDirectionPositions: 3,
        virtualBalance: 1000,
        isCommitteeConsensusCheckEnabled: false
      };

      const defaultDeps: AutoPilotEngineDependencies = {
        getGlobalSettings: () => defaultSettings,
        getCacheSignals: () => ({ data: [] }),
        getVirtualTrades: () => [...pushedTrades],
        pushVirtualTrade: vi.fn((t) => pushedTrades.push(t)),
        getVirtualBalance: () => 1000,
        setVirtualBalance: vi.fn(),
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
        executeRealOpenOnExchange: vi.fn(),
        setRealTradeSlTpOnExchange: vi.fn(),
        saveTradeDB: vi.fn(),
        saveBalanceDB: vi.fn(),
        saveSettings: vi.fn(),
        sendTelegramMessage: vi.fn(),
        getAtomicStoreRevision: () => 1,
        executeMainVirtualAutoEntry: vi.fn(async (params) => {
          const trade = {
            id: `VT-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
            symbol: params.symbol,
            side: params.tradeIntent?.side || (params.currentSig?.signal?.includes('SELL') ? 'SHORT' : 'LONG'),
            status: 'OPEN',
            price: params.marketInput?.price || 100,
            amount: params.calculatedAmount || 10,
            isAutoLearning: !!params.targetIsAutoLearning,
            isReal: false
          };
          return { executed: true, status: 'OPEN', trade };
        }),
        executeMainRealAutoEntry: vi.fn(),
        getLossStreakSizeDampening: () => 1.0,
        getWallAdjustedTp: (_sym, _isSell, _entry, target) => target,
        ...overrides
      };

      return { deps: defaultDeps, pushedTrades };
    }

    it('admits BOTH LONG and SHORT into available slots up to directional quota (3 LONG + 3 SHORT)', async () => {
      // Signals: 4 LONGs (higher scores 95, 93, 91, 89) and 4 SHORTs (scores 84, 82, 80, 78)
      const mockSignals = [
        {
          rawSymbol: 'BTC/USDT',
          signal: 'LONG',
          aiScore: 95,
          price: 60000,
          type: 'SAR REVERSAL',
          volumeSpike: 2.0,
          volume24h: 500000
        },
        {
          rawSymbol: 'ETH/USDT',
          signal: 'LONG',
          aiScore: 93,
          price: 3000,
          type: 'SPIRE',
          volumeSpike: 1.8,
          volume24h: 400000
        },
        {
          rawSymbol: 'SOL/USDT',
          signal: 'LONG',
          aiScore: 91,
          price: 150,
          type: 'WICK BOUNCE',
          volumeSpike: 1.5,
          volume24h: 300000
        },
        {
          rawSymbol: 'BNB/USDT',
          signal: 'LONG',
          aiScore: 89,
          price: 500,
          type: 'BOS BREAKOUT',
          volumeSpike: 1.5,
          volume24h: 300000
        },
        {
          rawSymbol: 'XRP/USDT',
          signal: 'SHORT',
          aiScore: 84,
          price: 0.6,
          type: 'SAR REVERSAL',
          volumeSpike: 1.9,
          volume24h: 500000
        },
        {
          rawSymbol: 'DOGE/USDT',
          signal: 'SHORT',
          aiScore: 82,
          price: 0.12,
          type: 'SPIRE CLIMAX',
          volumeSpike: 1.7,
          volume24h: 400000
        },
        {
          rawSymbol: 'ADA/USDT',
          signal: 'SHORT',
          aiScore: 80,
          price: 0.45,
          type: 'PARABOLIC BLOWOUT',
          volumeSpike: 1.5,
          volume24h: 300000
        },
        {
          rawSymbol: 'AVAX/USDT',
          signal: 'SHORT',
          aiScore: 78,
          price: 25,
          type: 'WICK RETEST',
          volumeSpike: 1.5,
          volume24h: 300000
        }
      ];

      const { deps, pushedTrades } = createMockAutopilotDeps({
        getCacheSignals: () => ({
          data: mockSignals,
          lastUpdated: Date.now(),
          marketRegime: 'RANGING',
          marketHealth: 80,
          btcTrend24h: 0.5
        })
      });

      await runAutopilotAndVirtualTradeEntry(deps);

      const longExecuted = pushedTrades.filter(t => t.side === 'LONG');
      const shortExecuted = pushedTrades.filter(t => t.side === 'SHORT');

      // Both sides must be admitted and executed up to max quota (3 each)
      expect(longExecuted.length).toBe(3);
      expect(shortExecuted.length).toBe(3);
      expect(pushedTrades.length).toBe(6);

      // Verify that higher aiScore of LONG did NOT starve SHORT
      expect(shortExecuted.map(t => t.symbol)).toEqual(['XRP/USDT', 'DOGE/USDT', 'ADA/USDT']);
      expect(longExecuted.map(t => t.symbol)).toEqual(['BTC/USDT', 'ETH/USDT', 'SOL/USDT']);
    });

    it('strictly prevents slot monopolization: 4th LONG is blocked by maxSameDir quota', async () => {
      // 5 LONG signals with score 99, 1 SHORT with score 80
      const mockSignals = [
        { rawSymbol: 'L1/USDT', signal: 'LONG', aiScore: 99, price: 10, type: 'SAR', volumeSpike: 2.0, volume24h: 500000 },
        { rawSymbol: 'L2/USDT', signal: 'LONG', aiScore: 98, price: 10, type: 'SAR', volumeSpike: 2.0, volume24h: 500000 },
        { rawSymbol: 'L3/USDT', signal: 'LONG', aiScore: 97, price: 10, type: 'SAR', volumeSpike: 2.0, volume24h: 500000 },
        { rawSymbol: 'L4/USDT', signal: 'LONG', aiScore: 96, price: 10, type: 'SAR', volumeSpike: 2.0, volume24h: 500000 },
        { rawSymbol: 'L5/USDT', signal: 'LONG', aiScore: 95, price: 10, type: 'SAR', volumeSpike: 2.0, volume24h: 500000 },
        { rawSymbol: 'S1/USDT', signal: 'SHORT', aiScore: 80, price: 10, type: 'SAR', volumeSpike: 2.0, volume24h: 500000 }
      ];

      const { deps, pushedTrades } = createMockAutopilotDeps({
        getCacheSignals: () => ({
          data: mockSignals,
          lastUpdated: Date.now(),
          marketRegime: 'RANGING',
          marketHealth: 80,
          btcTrend24h: 0.5
        })
      });

      await runAutopilotAndVirtualTradeEntry(deps);

      const longExecuted = pushedTrades.filter(t => t.side === 'LONG');
      const shortExecuted = pushedTrades.filter(t => t.side === 'SHORT');

      // LONGs cannot exceed 3 even with 99 score
      expect(longExecuted.length).toBe(3);
      // SHORT is executed despite lower score
      expect(shortExecuted.length).toBe(1);
      expect(shortExecuted[0].symbol).toBe('S1/USDT');
    });

    it('halts real trade execution when circuit breaker is active', async () => {
      const mockSignals = [
        { rawSymbol: 'BTC/USDT', signal: 'LONG', aiScore: 98, price: 60000, type: 'SAR', volumeSpike: 2.0, volume24h: 500000 },
        { rawSymbol: 'ETH/USDT', signal: 'SHORT', aiScore: 98, price: 3000, type: 'SAR', volumeSpike: 2.0, volume24h: 500000 }
      ];

      const executeRealOpenOnExchange = vi.fn();
      const { deps } = createMockAutopilotDeps({
        getGlobalSettings: () => ({
          isAutopilotEnabled: true,
          tradingMode: 'real',
          tradingExecutionMode: 'auto',
          exchangeApiConfig: { isEnabled: true, apiKey: 'test_key', secret: 'test_sec' },
          allowedTradingDirections: 'BOTH',
          maxActivePositionsReal: 6,
          maxSameDirectionPositions: 3,
          isCommitteeConsensusCheckEnabled: false
        }),
        executeRealOpenOnExchange,
        isCircuitBreakerActive: () => true,
        getCacheSignals: () => ({
          data: mockSignals,
          lastUpdated: Date.now(),
          marketRegime: 'RANGING',
          marketHealth: 80,
          btcTrend24h: 0.5
        })
      });

      await runAutopilotAndVirtualTradeEntry(deps);
      expect(executeRealOpenOnExchange).not.toHaveBeenCalled();
    });

    it('P0-2c: unresolved real exposure blocks same-symbol, max-position and same-direction auto entries', async () => {
      const executeMainRealAutoEntry = vi.fn();
      const executeRealOpenOnExchange = vi.fn();
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      let trades: any[] = [{
        id: 'RT-AUTO-UNKNOWN', symbol: 'BTC/USDT:USDT', status: 'OPEN_UNKNOWN',
        isReal: true, mode: 'AUTO', side: 'LONG', isAutoLearning: false, needsReconciliation: true
      }];
      const settings: any = {
        isAutopilotEnabled: true,
        tradingMode: 'real',
        tradingExecutionMode: 'auto',
        autopilotAggressiveness: 'aggressive',
        exchangeApiConfig: { isEnabled: true, apiKey: 'test_key', secret: 'test_sec', exchange: 'weex' },
        allowedTradingDirections: 'BOTH',
        maxActivePositionsReal: 2,
        maxSameDirectionPositions: 1,
        isCommitteeConsensusCheckEnabled: false,
        realTradingEvidenceGateEnabled: false,
        realRiskGuardEnabled: false
      };
      const { deps } = createMockAutopilotDeps({
        getGlobalSettings: () => settings,
        getVirtualTrades: () => trades,
        getCcxtClient: vi.fn().mockReturnValue({}),
        executeMainRealAutoEntry,
        executeRealOpenOnExchange,
        getCacheSignals: () => ({
          data: [
            { rawSymbol: 'BTC/USDT', signal: 'LONG', aiScore: 99, price: 100, type: 'SAR', volumeSpike: 2, volume24h: 500000 },
            { rawSymbol: 'SOL/USDT', signal: 'LONG', aiScore: 98, price: 100, type: 'SAR', volumeSpike: 2, volume24h: 500000 }
          ],
          lastUpdated: Date.now(), marketRegime: 'RANGING', marketHealth: 80, btcTrend24h: 0.5
        })
      });

      try {
        await runAutopilotAndVirtualTradeEntry(deps);
        expect(warnSpy).toHaveBeenCalledWith(
          '[REAL AUTOPILOT] Trade for BTC/USDT blocked: unresolved real entry RT-AUTO-UNKNOWN (OPEN_UNKNOWN) requires reconciliation; no new order submitted.'
        );
        expect(logSpy).toHaveBeenCalledWith(
          '[REAL AUTOPILOT] Trade for SOL/USDT blocked: Max active real positions in the same direction reached (1/1)'
        );
        expect(executeMainRealAutoEntry).not.toHaveBeenCalled();
        expect(executeRealOpenOnExchange).not.toHaveBeenCalled();

        warnSpy.mockClear();
        logSpy.mockClear();
        trades = [
          ...trades,
          { id: 'RT-AUTO-OPEN', symbol: 'ETH/USDT:USDT', status: 'OPEN', isReal: true, mode: 'AUTO', side: 'SHORT' }
        ];
        settings.maxSameDirectionPositions = 3;
        await runAutopilotAndVirtualTradeEntry(deps);
        expect(logSpy).toHaveBeenCalledWith(
          '[REAL AUTOPILOT] Trade for SOL/USDT blocked: Max active real positions limit reached (2/2)'
        );
        expect(executeMainRealAutoEntry).not.toHaveBeenCalled();
        expect(executeRealOpenOnExchange).not.toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
        logSpy.mockRestore();
      }
    });

    it('passes oteOptions when isOteEntryEnabled is true and OTE zone is valid', async () => {
      const mockSignals = [
        { rawSymbol: 'BTC/USDT', signal: 'LONG', aiScore: 98, price: 100, type: 'SAR', volumeSpike: 2.0, volume24h: 500000 }
      ];

      const executeRealOpenOnExchange = vi.fn().mockResolvedValue({ success: true, entryPrice: 97.02 });
      const executeMainRealAutoEntry = vi.fn(async (params, options) => {
        const side = params.tradeIntent?.side || (params.currentSig?.signal?.includes('SELL') ? 'SHORT' : 'LONG');
        await options.executionPort.executeRealOpenOnExchange(params.symbol, side, params.calculatedAmount, params.leverage);
        return { executed: true, status: 'OPEN', trade: { id: 'RT-1', symbol: params.symbol } };
      });

      const { deps } = createMockAutopilotDeps({
        getGlobalSettings: () => ({
          isAutopilotEnabled: true,
          isOteEntryEnabled: true,
          tradingMode: 'real',
          tradingExecutionMode: 'auto',
          autopilotAggressiveness: 'aggressive',
          exchangeApiConfig: { isEnabled: true, apiKey: 'test_key', secret: 'test_sec', exchange: 'weex' },
          allowedTradingDirections: 'BOTH',
          maxActivePositionsReal: 6,
          maxSameDirectionPositions: 3,
          isCommitteeConsensusCheckEnabled: false,
          // Explicit opt-out in this unit test so it isolates OTE option forwarding without 150 historical trades
          realTradingEvidenceGateEnabled: false
        }),
        getGlobalTrueOhlcv: () => ({
          'BTCUSDT': { localLow5m: 90, localHigh5m: 100 },
          'BTC/USDT': { localLow5m: 90, localHigh5m: 100 }
        }),
        executeRealOpenOnExchange,
        executeMainRealAutoEntry,
        fetchCachedRealBalance: vi.fn().mockResolvedValue({ USDT: { total: 500, free: 500 } }),
        getCcxtClient: vi.fn().mockReturnValue({}),
        isCircuitBreakerActive: () => false,
        getCacheSignals: () => ({
          data: mockSignals,
          lastUpdated: Date.now(),
          marketRegime: 'RANGING',
          marketHealth: 80,
          btcTrend24h: 0.5
        })
      });

      await runAutopilotAndVirtualTradeEntry(deps);
      await new Promise(r => setTimeout(r, 50));

      expect(executeRealOpenOnExchange).toHaveBeenCalledTimes(1);
      const callArgs = executeRealOpenOnExchange.mock.calls[0];
      expect(callArgs.length).toBe(5);
      expect(callArgs[0]).toBe('BTC/USDT');
      expect(callArgs[1]).toBe('LONG');
      expect(callArgs[4]).toEqual({
        targetPrice: 95.59,
        timeoutMs: undefined
      });
    });

    it('does NOT pass oteOptions when isOteEntryEnabled is false or unset', async () => {
      const mockSignals = [
        { rawSymbol: 'ETH/USDT', signal: 'LONG', aiScore: 98, price: 100, type: 'SAR', volumeSpike: 2.0, volume24h: 500000 }
      ];

      const executeRealOpenOnExchange = vi.fn().mockResolvedValue({ success: true, entryPrice: 100 });
      const executeMainRealAutoEntry = vi.fn(async (params, options) => {
        await options.executionPort.executeRealOpenOnExchange(params.symbol, params.side, params.calculatedAmount, params.leverage);
        return { executed: true, status: 'OPEN', trade: { id: 'RT-2', symbol: params.symbol } };
      });

      const { deps } = createMockAutopilotDeps({
        getGlobalSettings: () => ({
          isAutopilotEnabled: true,
          isOteEntryEnabled: false,
          tradingMode: 'real',
          tradingExecutionMode: 'auto',
          autopilotAggressiveness: 'aggressive',
          exchangeApiConfig: { isEnabled: true, apiKey: 'test_key', secret: 'test_sec', exchange: 'weex' },
          allowedTradingDirections: 'BOTH',
          maxActivePositionsReal: 6,
          maxSameDirectionPositions: 3,
          isCommitteeConsensusCheckEnabled: false,
          realTradingEvidenceGateEnabled: false
        }),
        getGlobalTrueOhlcv: () => ({
          'ETH/USDT': { localLow5m: 90, localHigh5m: 100 }
        }),
        executeRealOpenOnExchange,
        executeMainRealAutoEntry,
        fetchCachedRealBalance: vi.fn().mockResolvedValue({ USDT: { total: 500, free: 500 } }),
        getCcxtClient: vi.fn().mockReturnValue({}),
        isCircuitBreakerActive: () => false,
        getCacheSignals: () => ({
          data: mockSignals,
          lastUpdated: Date.now(),
          marketRegime: 'RANGING',
          marketHealth: 80,
          btcTrend24h: 0.5
        })
      });

      await runAutopilotAndVirtualTradeEntry(deps);
      await new Promise(r => setTimeout(r, 50));

      expect(executeRealOpenOnExchange).toHaveBeenCalledTimes(1);
      const callArgs = executeRealOpenOnExchange.mock.calls[0];
      expect(callArgs.length).toBe(4);
    });

    it('does NOT pass oteOptions when OTE zone calculation is invalid even if isOteEntryEnabled is true', async () => {
      const mockSignals = [
        { rawSymbol: 'SOL/USDT', signal: 'LONG', aiScore: 98, price: 100, type: 'SAR', volumeSpike: 2.0, volume24h: 500000 }
      ];

      const executeRealOpenOnExchange = vi.fn().mockResolvedValue({ success: true, entryPrice: 100 });
      const executeMainRealAutoEntry = vi.fn(async (params, options) => {
        await options.executionPort.executeRealOpenOnExchange(params.symbol, params.side, params.calculatedAmount, params.leverage);
        return { executed: true, status: 'OPEN', trade: { id: 'RT-3', symbol: params.symbol } };
      });

      const { deps } = createMockAutopilotDeps({
        getGlobalSettings: () => ({
          isAutopilotEnabled: true,
          isOteEntryEnabled: true,
          tradingMode: 'real',
          tradingExecutionMode: 'auto',
          autopilotAggressiveness: 'aggressive',
          exchangeApiConfig: { isEnabled: true, apiKey: 'test_key', secret: 'test_sec', exchange: 'weex' },
          allowedTradingDirections: 'BOTH',
          maxActivePositionsReal: 6,
          maxSameDirectionPositions: 3,
          isCommitteeConsensusCheckEnabled: false,
          realTradingEvidenceGateEnabled: false
        }),
        getGlobalTrueOhlcv: () => ({
          // Both high and low equal to price => range = 0 => isValid = false
          'SOL/USDT': { localLow5m: 100, localHigh5m: 100 }
        }),
        executeRealOpenOnExchange,
        executeMainRealAutoEntry,
        fetchCachedRealBalance: vi.fn().mockResolvedValue({ USDT: { total: 500, free: 500 } }),
        getCcxtClient: vi.fn().mockReturnValue({}),
        isCircuitBreakerActive: () => false,
        getCacheSignals: () => ({
          data: mockSignals,
          lastUpdated: Date.now(),
          marketRegime: 'RANGING',
          marketHealth: 80,
          btcTrend24h: 0.5
        })
      });

      await runAutopilotAndVirtualTradeEntry(deps);
      await new Promise(r => setTimeout(r, 50));

      expect(executeRealOpenOnExchange).toHaveBeenCalledTimes(1);
      const callArgs = executeRealOpenOnExchange.mock.calls[0];
      expect(callArgs.length).toBe(4);
    });

    it('fails closed when REAL USDT balance is missing, malformed, or zero instead of assuming fallback capital', async () => {
      for (const balanceResult of [null, { USDT: { total: Number.NaN, free: Number.NaN } }, { USDT: { total: 0, free: 100 } }]) {
        const executeMainRealAutoEntry = vi.fn();
        const executeRealOpenOnExchange = vi.fn();
        const { deps } = createMockAutopilotDeps({
          getGlobalSettings: () => ({
            isAutopilotEnabled: true,
            tradingMode: 'real',
            tradingExecutionMode: 'auto',
            autopilotAggressiveness: 'aggressive',
            exchangeApiConfig: { isEnabled: true, apiKey: 'test_key', secret: 'test_sec', exchange: 'weex' },
            allowedTradingDirections: 'BOTH',
            maxActivePositionsReal: 6,
            maxSameDirectionPositions: 3,
            isCommitteeConsensusCheckEnabled: false,
            realTradingEvidenceGateEnabled: false,
            realRiskGuardEnabled: false
          }),
          getGlobalTrueOhlcv: () => ({ 'BTC/USDT': { localLow5m: 90, localHigh5m: 100 } }),
          getCcxtClient: vi.fn().mockReturnValue({}),
          fetchCachedRealBalance: vi.fn().mockResolvedValue(balanceResult),
          executeMainRealAutoEntry,
          executeRealOpenOnExchange,
          getCacheSignals: () => ({
            data: [{ rawSymbol: 'BTC/USDT', signal: 'LONG', aiScore: 99, price: 100, type: 'SAR', volumeSpike: 2, volume24h: 500000 }],
            lastUpdated: Date.now(), marketRegime: 'RANGING', marketHealth: 80, btcTrend24h: 0.5
          })
        });

        await runAutopilotAndVirtualTradeEntry(deps);
        await new Promise(resolve => setTimeout(resolve, 30));
        expect(executeMainRealAutoEntry).not.toHaveBeenCalled();
        expect(executeRealOpenOnExchange).not.toHaveBeenCalled();
      }
    });

    it('blocks real autopilot entry under default Evidence Gate when clean trades are insufficient', async () => {
      const mockSignals = [
        { rawSymbol: 'ADA/USDT', signal: 'LONG', aiScore: 98, price: 1.0, type: 'SAR', volumeSpike: 2.0, volume24h: 500000 }
      ];

      const executeRealOpenOnExchange = vi.fn().mockResolvedValue({ success: true, entryPrice: 1.0 });
      const executeMainRealAutoEntry = vi.fn(async (params, options) => {
        await options.executionPort.executeRealOpenOnExchange(params.symbol, params.side, params.calculatedAmount, params.leverage);
        return { executed: true, status: 'OPEN', trade: { id: 'RT-BLOCKED', symbol: params.symbol } };
      });

      const { deps } = createMockAutopilotDeps({
        getGlobalSettings: () => ({
          isAutopilotEnabled: true,
          tradingMode: 'real',
          tradingExecutionMode: 'auto',
          autopilotAggressiveness: 'aggressive',
          exchangeApiConfig: { isEnabled: true, apiKey: 'test_key', secret: 'test_sec', exchange: 'weex' },
          allowedTradingDirections: 'BOTH',
          maxActivePositionsReal: 6,
          maxSameDirectionPositions: 3,
          isCommitteeConsensusCheckEnabled: false
        }),
        getGlobalTrueOhlcv: () => ({
          'ADA/USDT': { localLow5m: 0.95, localHigh5m: 1.05 }
        }),
        executeRealOpenOnExchange,
        executeMainRealAutoEntry,
        fetchCachedRealBalance: vi.fn().mockResolvedValue({ USDT: { total: 500, free: 500 } }),
        getCcxtClient: vi.fn().mockReturnValue({}),
        isCircuitBreakerActive: () => false,
        getCacheSignals: () => ({
          data: mockSignals,
          lastUpdated: Date.now(),
          marketRegime: 'RANGING',
          marketHealth: 80,
          btcTrend24h: 0.5
        })
      });

      await runAutopilotAndVirtualTradeEntry(deps);
      await new Promise(r => setTimeout(r, 50));

      expect(executeRealOpenOnExchange).not.toHaveBeenCalled();
    });

    it('queues candidate into oteVirtualQueue when isOteEntryEnabled is true and OTE zone is valid on virtual path', async () => {
      clearOtePendingCandidates();
      const mockSignals = [
        { rawSymbol: 'BTC/USDT', signal: 'LONG', aiScore: 98, price: 100, type: 'SAR', volumeSpike: 2.0, volume24h: 500000 }
      ];

      const executeMainVirtualAutoEntry = vi.fn(async (params) => {
        return { executed: true, status: 'OPEN', trade: { id: 'VT-OTE-1', symbol: params.symbol } };
      });

      const { deps } = createMockAutopilotDeps({
        getGlobalSettings: () => ({
          isAutopilotEnabled: true,
          isOteEntryEnabled: true,
          tradingMode: 'virtual',
          tradingExecutionMode: 'auto',
          autopilotAggressiveness: 'aggressive',
          allowedTradingDirections: 'BOTH',
          maxActivePositionsVirtual: 6,
          maxSameDirectionPositions: 3,
          isCommitteeConsensusCheckEnabled: false
        }),
        getGlobalTrueOhlcv: () => ({
          'BTCUSDT': { localLow5m: 90, localHigh5m: 110 }
        }),
        executeMainVirtualAutoEntry,
        isCircuitBreakerActive: () => false,
        getCacheSignals: () => ({
          data: mockSignals,
          lastUpdated: Date.now(),
          marketRegime: 'RANGING',
          marketHealth: 80,
          btcTrend24h: 0.5
        })
      });

      await runAutopilotAndVirtualTradeEntry(deps);
      await new Promise(r => setTimeout(r, 50));

      // Immediate virtual auto entry should NOT have been called because it was queued
      expect(executeMainVirtualAutoEntry).not.toHaveBeenCalled();

      // Should be in pending queue
      const pending = getOtePendingCandidates();
      expect(pending.length).toBe(1);
      expect(pending[0].symbol).toBe('BTC/USDT');
      expect(pending[0].context).toBeDefined();
      expect(typeof pending[0].context.executeVirtualEntry).toBe('function');

      // Now execute the queued candidate with price override
      await pending[0].context.executeVirtualEntry(95.5);
      expect(executeMainVirtualAutoEntry).toHaveBeenCalledTimes(1);
      const entryParams = executeMainVirtualAutoEntry.mock.calls[0][0];
      expect(entryParams.marketInput.price).toBe(95.5);
    });

    it('routes scanner-consensus rejection through the canonical coordinator without OTE queueing or execution', async () => {
      clearOtePendingCandidates();
      resetFunnelForTest();
      const mockSignals = [
        {
          rawSymbol: 'BTC/USDT',
          signal: 'LONG',
          aiScore: 98,
          price: 100,
          type: 'SAR',
          volumeSpike: 2.0,
          volume24h: 500000,
          decisionTrace: {
            consensusScore: 42,
            requiredScore: 75,
            passedConsensus: false,
            factors: []
          }
        }
      ];
      const executeMainVirtualAutoEntry = vi.fn(async (params) => ({
        executed: false,
        status: 'REJECTED',
        reason: 'CONSENSUS_REJECTED: canonical gate',
        decisionBundle: {
          correlationId: params.tradeIntent.correlationId,
          verdict: 'REJECT',
          reason: 'CONSENSUS_REJECTED: canonical gate'
        }
      }));
      const { deps, pushedTrades } = createMockAutopilotDeps({
        getGlobalSettings: () => ({
          isAutopilotEnabled: true,
          isOteEntryEnabled: true,
          tradingMode: 'virtual',
          tradingExecutionMode: 'auto',
          autopilotAggressiveness: 'aggressive',
          allowedTradingDirections: 'BOTH',
          maxActivePositionsVirtual: 6,
          maxSameDirectionPositions: 3,
          isCommitteeConsensusCheckEnabled: true
        }),
        getGlobalTrueOhlcv: () => ({
          'BTCUSDT': { localLow5m: 90, localHigh5m: 110 }
        }),
        executeMainVirtualAutoEntry,
        isCircuitBreakerActive: () => false,
        getCacheSignals: () => ({
          data: mockSignals,
          lastUpdated: Date.now(),
          marketRegime: 'RANGING',
          marketHealth: 80,
          btcTrend24h: 0.5
        })
      });

      await runAutopilotAndVirtualTradeEntry(deps);

      expect(executeMainVirtualAutoEntry).toHaveBeenCalledTimes(1);
      expect(executeMainVirtualAutoEntry.mock.calls[0][0].currentSig.decisionTrace.consensusScore).toBe(42);
      expect(getOtePendingCandidates()).toHaveLength(0);
      expect(pushedTrades).toHaveLength(0);
      expect(getFunnelData().aggregated['shield_consensus|committee_consensus_low']).toBe(1);
      resetFunnelForTest();
    });

    it('routes liquidity and wick checklist rejections through the canonical coordinator without OTE or trades', async () => {
      clearOtePendingCandidates();
      resetFunnelForTest();
      const mockSignals = [
        {
          rawSymbol: 'BTC/USDT',
          signal: 'LONG',
          aiScore: 98,
          price: 100,
          type: 'SAR',
          volumeSpike: 2.0,
          volume24h: 500000,
          decisionTrace: {
            consensusScore: 90,
            requiredScore: 75,
            passedConsensus: true,
            factors: [{ name: 'LIQUIDITY_SWEEP', passed: false }]
          }
        },
        {
          rawSymbol: 'ETH/USDT',
          signal: 'LONG',
          aiScore: 97,
          price: 200,
          type: 'WICK RETEST',
          volumeSpike: 2.0,
          volume24h: 500000,
          decisionTrace: {
            consensusScore: 90,
            requiredScore: 75,
            passedConsensus: true,
            factors: [
              { name: 'LIQUIDITY_SWEEP', passed: true },
              { name: 'WICK_REJECTION', passed: false }
            ]
          }
        }
      ];
      const executeMainVirtualAutoEntry = vi.fn(async (params) => {
        const failedFactor = params.currentSig.decisionTrace.factors.find((factor: any) => factor.passed === false);
        const reason = failedFactor?.name === 'LIQUIDITY_SWEEP'
          ? 'LIQUIDITY_SWEEP_UNCONFIRMED: canonical gate'
          : 'WICK_REJECTION_UNCONFIRMED: canonical gate';
        return {
          executed: false,
          status: 'REJECTED',
          reason,
          decisionBundle: {
            correlationId: params.tradeIntent.correlationId,
            verdict: 'REJECT',
            reason
          }
        };
      });
      const { deps, pushedTrades } = createMockAutopilotDeps({
        getGlobalSettings: () => ({
          isAutopilotEnabled: true,
          isOteEntryEnabled: true,
          isLiquiditySweepFilterEnabled: true,
          tradingMode: 'virtual',
          tradingExecutionMode: 'auto',
          autopilotAggressiveness: 'aggressive',
          allowedTradingDirections: 'BOTH',
          maxActivePositionsVirtual: 6,
          maxSameDirectionPositions: 3,
          isCommitteeConsensusCheckEnabled: true
        }),
        getGlobalTrueOhlcv: () => ({
          'BTCUSDT': { localLow5m: 90, localHigh5m: 110 },
          'ETHUSDT': { localLow5m: 180, localHigh5m: 220 }
        }),
        executeMainVirtualAutoEntry,
        isCircuitBreakerActive: () => false,
        getCacheSignals: () => ({
          data: mockSignals,
          lastUpdated: Date.now(),
          marketRegime: 'RANGING',
          marketHealth: 80,
          btcTrend24h: 0.5
        })
      });

      await runAutopilotAndVirtualTradeEntry(deps);

      expect(executeMainVirtualAutoEntry).toHaveBeenCalledTimes(2);
      expect(executeMainVirtualAutoEntry.mock.calls.map(([params]: any[]) => params.symbol))
        .toEqual(expect.arrayContaining(['BTC/USDT', 'ETH/USDT']));
      expect(getOtePendingCandidates()).toHaveLength(0);
      expect(pushedTrades).toHaveLength(0);
      const funnel = getFunnelData();
      expect(funnel.aggregated['shield_liquidity_sweep|liquidity_sweep_unconfirmed']).toBe(1);
      expect(funnel.aggregated['shield_wick|wick_rejection_unconfirmed']).toBe(1);

      // Identical scanner refreshes must not inflate decision/forward evidence.
      await runAutopilotAndVirtualTradeEntry(deps);
      expect(executeMainVirtualAutoEntry).toHaveBeenCalledTimes(2);
      expect(getOtePendingCandidates()).toHaveLength(0);
      expect(pushedTrades).toHaveLength(0);
      resetFunnelForTest();
    });

    it('executes immediately without queueing when isOteEntryEnabled is false on virtual path', async () => {
      clearOtePendingCandidates();
      const mockSignals = [
        { rawSymbol: 'BTC/USDT', signal: 'LONG', aiScore: 98, price: 100, type: 'SAR', volumeSpike: 2.0, volume24h: 500000 }
      ];

      const executeMainVirtualAutoEntry = vi.fn(async (params) => {
        return { executed: true, status: 'OPEN', trade: { id: 'VT-DIRECT-1', symbol: params.symbol } };
      });

      const { deps } = createMockAutopilotDeps({
        getGlobalSettings: () => ({
          isAutopilotEnabled: true,
          isOteEntryEnabled: false,
          tradingMode: 'virtual',
          tradingExecutionMode: 'auto',
          autopilotAggressiveness: 'aggressive',
          allowedTradingDirections: 'BOTH',
          maxActivePositionsVirtual: 6,
          maxSameDirectionPositions: 3,
          isCommitteeConsensusCheckEnabled: false
        }),
        getGlobalTrueOhlcv: () => ({
          'BTCUSDT': { localLow5m: 90, localHigh5m: 110 }
        }),
        executeMainVirtualAutoEntry,
        isCircuitBreakerActive: () => false,
        getCacheSignals: () => ({
          data: mockSignals,
          lastUpdated: Date.now(),
          marketRegime: 'RANGING',
          marketHealth: 80,
          btcTrend24h: 0.5
        })
      });

      await runAutopilotAndVirtualTradeEntry(deps);
      await new Promise(r => setTimeout(r, 50));

      expect(executeMainVirtualAutoEntry).toHaveBeenCalledTimes(1);
      const pending = getOtePendingCandidates();
      expect(pending.length).toBe(0);
    });

    it('does NOT halt virtual trading when drawdown threshold is breached as long as autopilot is enabled', async () => {
      const mockSignals = [
        { rawSymbol: 'BTC/USDT', signal: 'LONG', aiScore: 98, price: 100, type: 'SAR', volumeSpike: 2.0, volume24h: 500000 }
      ];

      const executeMainVirtualAutoEntry = vi.fn(async (params, options) => {
        return {
          executed: true,
          status: 'OPEN',
          trade: { id: 'VT-DRAWDOWN-1', symbol: params.symbol, side: 'LONG' }
        };
      });

      // Virtual balance is 100 but startOfDayBalance is 200 (-50% drawdown)
      const { deps } = createMockAutopilotDeps({
        getGlobalSettings: () => ({
          isAutopilotEnabled: true,
          tradingMode: 'virtual',
          tradingExecutionMode: 'auto',
          autopilotAggressiveness: 'aggressive',
          allowedTradingDirections: 'BOTH',
          maxActivePositionsVirtual: 6,
          maxSameDirectionPositions: 3,
          isCommitteeConsensusCheckEnabled: false
        }),
        getVirtualBalance: () => 100,
        getStartOfDayBalance: () => 200,
        executeMainVirtualAutoEntry,
        isCircuitBreakerActive: () => false,
        getCacheSignals: () => ({
          data: mockSignals,
          lastUpdated: Date.now(),
          marketRegime: 'RANGING',
          marketHealth: 80,
          btcTrend24h: 0.5
        })
      });

      await runAutopilotAndVirtualTradeEntry(deps);

      // Verify that Bear approved and trade was executed despite -50% drawdown
      expect(executeMainVirtualAutoEntry).toHaveBeenCalledTimes(1);
      const calledContext = executeMainVirtualAutoEntry.mock.calls[0][1];
      expect(calledContext.bearDecision.approved).toBe(true);
      expect(calledContext.bearDecision.action).toBe('APPROVE');
    });

    it('strictly caps total simultaneous open trades to maximum 6 even when 20 signals are generated', async () => {
      const executeMainVirtualAutoEntry = vi.fn(async (params) => {
        return {
          executed: true,
          status: 'SUCCESS',
          trade: {
            id: `VT-${Date.now()}-${params.symbol}`,
            symbol: params.symbol,
            side: params.tradeIntent.side,
            status: 'OPEN',
            amount: 50,
            entryPrice: 100
          }
        };
      });

      // Provide 20 candidate signals (10 LONG + 10 SHORT) with high scores
      const massiveSignals = [];
      for (let i = 1; i <= 10; i++) {
        massiveSignals.push({
          id: `sig_long_${i}`,
          symbol: `L${i}/USDT`,
          signal: 'BUY',
          price: 100,
          exchange: 'weex',
          aiScore: 95 - i,
          volatility: 2.0,
          volumeSpike: 2.5,
          volume24h: 300000,
          matchedPattern: '1m Spire Climax',
          atr: 1.5,
          orderBookImbalance: 60
        });
        massiveSignals.push({
          id: `sig_short_${i}`,
          symbol: `S${i}/USDT`,
          signal: 'SELL',
          price: 100,
          exchange: 'weex',
          aiScore: 95 - i,
          volatility: 2.0,
          volumeSpike: 2.5,
          volume24h: 300000,
          matchedPattern: '1m Spire Climax',
          atr: 1.5,
          orderBookImbalance: 40
        });
      }

      const virtualTrades: any[] = [];
      const { deps } = createMockAutopilotDeps({
        getVirtualTrades: () => virtualTrades,
        pushVirtualTrade: (t: any) => {
          if (!virtualTrades.some(existing => existing.id === t.id)) {
            virtualTrades.push(t);
          }
        },
        executeMainVirtualAutoEntry,
        getCacheSignals: () => ({
          data: massiveSignals,
          lastUpdated: Date.now(),
          marketRegime: 'RANGING',
          marketHealth: 80,
          btcTrend24h: 0.5
        })
      });

      await runAutopilotAndVirtualTradeEntry(deps);

      // Must execute EXACTLY 6 trades (3 LONG + 3 SHORT), never 20!
      expect(executeMainVirtualAutoEntry).toHaveBeenCalledTimes(6);
      expect(virtualTrades.filter(t => t.status === 'OPEN').length).toBe(6);
      expect(virtualTrades.filter(t => t.status === 'OPEN' && t.side === 'LONG').length).toBe(3);
      expect(virtualTrades.filter(t => t.status === 'OPEN' && t.side === 'SHORT').length).toBe(3);
    });

    describe('3. T2.2: blockEntriesOnEstimatedFeatures & entryDiagnostics', () => {
      const estimatedSignal = {
        id: 'sig_est_1',
        symbol: 'SOL/USDT',
        signal: 'SELL',
        price: 150,
        exchange: 'weex',
        aiScore: 92,
        volatility: 2.0,
        volumeSpike: 3.5,
        volume24h: 300000,
        matchedPattern: 'Volume Climax (Predictive Dump)',
        dataQuality: 'ESTIMATED',
        estimatedFields: ['rsi1h', 'volumeSpike', 'wicks', 'sar'],
        shadowRegimeReal: 'HIGH_VOLATILITY'
      };

      it('when blockEntriesOnEstimatedFeatures is false (default): allows entry and records shadow diagnostics', async () => {
        const virtualTrades: any[] = [];
        const { deps } = createMockAutopilotDeps({
          getGlobalSettings: () => ({
            isAutopilotEnabled: true,
            tradingMode: 'virtual',
            tradingExecutionMode: 'auto',
            autopilotAggressiveness: 'aggressive',
            allowedTradingDirections: 'BOTH',
            maxActivePositionsVirtual: 6,
            maxSameDirectionPositions: 3,
            virtualBalance: 1000,
            isCommitteeConsensusCheckEnabled: false,
            blockEntriesOnEstimatedFeatures: false // Default
          }),
          getVirtualTrades: () => virtualTrades,
          pushVirtualTrade: (t: any) => {
            virtualTrades.push(t);
          },
          getCacheSignals: () => ({
            data: [estimatedSignal],
            lastUpdated: Date.now(),
            marketRegime: 'RANGING_FLAT',
            marketHealth: 80,
            btcTrend24h: 0.2
          })
        });

        await runAutopilotAndVirtualTradeEntry(deps);

        expect(virtualTrades).toHaveLength(1);
        const opened = virtualTrades[0];
        expect(opened.symbol).toBe('SOL/USDT');
        expect(opened.entryDiagnostics).toBeDefined();
        expect(opened.entryDiagnostics.dataQuality).toBe('ESTIMATED');
        expect(opened.entryDiagnostics.estimatedFields).toContain('rsi1h');
        expect(opened.entryDiagnostics.shadow.wouldBlockEstimatedFeatures).toBe(true);
        expect(opened.entryDiagnostics.shadow.regimeReal).toBe('HIGH_VOLATILITY');
      });

      it('when blockEntriesOnEstimatedFeatures is true: skips candidate with ESTIMATED features', async () => {
        const virtualTrades: any[] = [];
        const { deps } = createMockAutopilotDeps({
          getGlobalSettings: () => ({
            isAutopilotEnabled: true,
            tradingMode: 'virtual',
            tradingExecutionMode: 'auto',
            autopilotAggressiveness: 'aggressive',
            allowedTradingDirections: 'BOTH',
            maxActivePositionsVirtual: 6,
            maxSameDirectionPositions: 3,
            virtualBalance: 1000,
            isCommitteeConsensusCheckEnabled: false,
            blockEntriesOnEstimatedFeatures: true // Activated gate
          }),
          getVirtualTrades: () => virtualTrades,
          pushVirtualTrade: (t: any) => {
            virtualTrades.push(t);
          },
          getCacheSignals: () => ({
            data: [estimatedSignal],
            lastUpdated: Date.now(),
            marketRegime: 'RANGING_FLAT',
            marketHealth: 80,
            btcTrend24h: 0.2
          })
        });

        await runAutopilotAndVirtualTradeEntry(deps);

        expect(virtualTrades).toHaveLength(0);
      });
    });

    describe('4. T3.1 & T3.3: modelSideAwareFeatures & requireModelMaturity', () => {
      const longSignal = {
        id: 'sig_long_v2',
        symbol: 'ADA/USDT',
        signal: 'BUY',
        price: 0.5,
        exchange: 'weex',
        aiScore: 80,
        volatility: 2.0,
        volumeSpike: 2.0,
        volume24h: 500000,
        matchedPattern: 'Reversal from Dump',
        dataQuality: 'REAL',
        estimatedFields: []
      };

      it('when modelSideAwareFeatures is false (default): writes featuresVersion 1 and logs pSideAware in shadow', async () => {
        const virtualTrades: any[] = [];
        const { deps } = createMockAutopilotDeps({
          getGlobalSettings: () => ({
            isAutopilotEnabled: true,
            tradingMode: 'virtual',
            tradingExecutionMode: 'auto',
            autopilotAggressiveness: 'aggressive',
            allowedTradingDirections: 'BOTH',
            maxActivePositionsVirtual: 6,
            maxSameDirectionPositions: 3,
            virtualBalance: 1000,
            isCommitteeConsensusCheckEnabled: false,
            modelSideAwareFeatures: false // Default
          }),
          calculateConfidenceProbability: vi.fn((_sym, _price, _vol, side) => {
            if (side === 'LONG') {
              return { p: 0.72, features: [1, 25, 0, 0, 0, 1, 0, 0.4, 1, 0, 1] };
            }
            return { p: 0.45, features: [1, -25, 0, 0, 0, 1, 0, 0.1, 0, 0, -1] }; // legacy inverted
          }),
          getVirtualTrades: () => virtualTrades,
          pushVirtualTrade: (t: any) => {
            virtualTrades.push(t);
          },
          getCacheSignals: () => ({
            data: [longSignal],
            lastUpdated: Date.now(),
            marketRegime: 'RANGING_FLAT',
            marketHealth: 80,
            btcTrend24h: 0.0
          })
        });

        await runAutopilotAndVirtualTradeEntry(deps);

        expect(virtualTrades).toHaveLength(1);
        const opened = virtualTrades[0];
        expect(opened.featuresVersion).toBe(1);
        expect(opened.entryDiagnostics.featuresVersion).toBe(1);
        expect(opened.entryDiagnostics.quantP).toBe(0.45); // legacy
        expect(opened.entryDiagnostics.shadow.pSideAware).toBe(0.72); // side aware shadow
      });

      it('when modelSideAwareFeatures is true: writes featuresVersion 2 and uses side-aware probability', async () => {
        const virtualTrades: any[] = [];
        const { deps } = createMockAutopilotDeps({
          getGlobalSettings: () => ({
            isAutopilotEnabled: true,
            tradingMode: 'virtual',
            tradingExecutionMode: 'auto',
            autopilotAggressiveness: 'aggressive',
            allowedTradingDirections: 'BOTH',
            maxActivePositionsVirtual: 6,
            maxSameDirectionPositions: 3,
            virtualBalance: 1000,
            isCommitteeConsensusCheckEnabled: false,
            modelSideAwareFeatures: true // Activated
          }),
          calculateConfidenceProbability: vi.fn((_sym, _price, _vol, side) => {
            if (side === 'LONG') {
              return { p: 0.75, features: [1, 28, 0, 0, 0, 1, 0, 0.5, 1, 0, 1] };
            }
            return { p: 0.40, features: [1, -28, 0, 0, 0, 1, 0, 0.1, 0, 0, -1] };
          }),
          getVirtualTrades: () => virtualTrades,
          pushVirtualTrade: (t: any) => {
            virtualTrades.push(t);
          },
          getCacheSignals: () => ({
            data: [longSignal],
            lastUpdated: Date.now(),
            marketRegime: 'RANGING_FLAT',
            marketHealth: 80,
            btcTrend24h: 0.0
          })
        });

        await runAutopilotAndVirtualTradeEntry(deps);

        expect(virtualTrades).toHaveLength(1);
        const opened = virtualTrades[0];
        expect(opened.featuresVersion).toBe(2);
        expect(opened.entryDiagnostics.featuresVersion).toBe(2);
        expect(opened.entryDiagnostics.quantP).toBe(0.75); // side aware used
      });

      it('when requireModelMaturity is true and samples < 100: pAdjustment is 0', async () => {
        const virtualTrades: any[] = [];
        const { deps } = createMockAutopilotDeps({
          getGlobalSettings: () => ({
            isAutopilotEnabled: true,
            tradingMode: 'virtual',
            tradingExecutionMode: 'auto',
            autopilotAggressiveness: 'aggressive',
            allowedTradingDirections: 'BOTH',
            maxActivePositionsVirtual: 6,
            maxSameDirectionPositions: 3,
            virtualBalance: 1000,
            isCommitteeConsensusCheckEnabled: false,
            requireModelMaturity: true,
            modelMinSamplesForAdjustment: 100
          }),
          calculateConfidenceProbability: vi.fn(() => ({
            p: 0.85, // probDiff = +0.35 -> would normally adjust by +8 pts
            features: [1, 20, 0, 0, 0, 1, 0, 0.4, 1, 0, 1]
          })),
          getVirtualTrades: () => virtualTrades, // 0 mature closed trades
          pushVirtualTrade: (t: any) => {
            virtualTrades.push(t);
          },
          getCacheSignals: () => ({
            data: [{ ...longSignal, aiScore: 75 }],
            lastUpdated: Date.now(),
            marketRegime: 'RANGING_FLAT',
            marketHealth: 80,
            btcTrend24h: 0.0
          })
        });

        await runAutopilotAndVirtualTradeEntry(deps);

        expect(virtualTrades).toHaveLength(1);
        const opened = virtualTrades[0];
        // Score should NOT have been adjusted by +8 points because model is immature
        expect(opened.entryDiagnostics.aiScoreFinal).toBe(75);
        expect(opened.entryDiagnostics.shadow.pAdjustmentWouldBeZero).toBe(true);
      });

      it('when requireModelMaturity is true and samples >= 100: pAdjustment IS applied', async () => {
        const matureHistory = Array.from({ length: 100 }, (_, i) => ({
          id: `mature_${i}`,
          symbol: 'BTC/USDT',
          side: 'LONG',
          status: 'CLOSED',
          featuresVersion: 2,
          features: [1, 20, 0, 0, 0, 1, 0, 0.4, 1, 0, 1],
          pnlPercent: 2.0
        }));
        const virtualTrades: any[] = [...matureHistory];
        const { deps } = createMockAutopilotDeps({
          getGlobalSettings: () => ({
            isAutopilotEnabled: true,
            tradingMode: 'virtual',
            tradingExecutionMode: 'auto',
            autopilotAggressiveness: 'aggressive',
            allowedTradingDirections: 'BOTH',
            maxActivePositionsVirtual: 6,
            maxSameDirectionPositions: 3,
            virtualBalance: 1000,
            isCommitteeConsensusCheckEnabled: false,
            requireModelMaturity: true,
            modelMinSamplesForAdjustment: 100
          }),
          calculateConfidenceProbability: vi.fn(() => ({
            p: 0.85, // probDiff = +0.35 -> adjusts +8 pts when model is mature
            features: [1, 20, 0, 0, 0, 1, 0, 0.4, 1, 0, 1]
          })),
          getVirtualTrades: () => virtualTrades,
          pushVirtualTrade: (t: any) => {
            virtualTrades.push(t);
          },
          getCacheSignals: () => ({
            data: [{ ...longSignal, aiScore: 75 }],
            lastUpdated: Date.now(),
            marketRegime: 'RANGING_FLAT',
            marketHealth: 80,
            btcTrend24h: 0.0
          })
        });

        await runAutopilotAndVirtualTradeEntry(deps);

        const opened = virtualTrades.find(t => t.id && !String(t.id).startsWith('mature_'));
        expect(opened).toBeDefined();
        expect(opened.entryDiagnostics.aiScoreFinal).toBe(83);
        expect(opened.entryDiagnostics.shadow.pAdjustmentWouldBeZero).toBe(false);
      });
    });

    describe('5. Audit Regression Guards (OTE Deduplication & None/Flat Pattern Rejection)', () => {
      it('does NOT queue duplicate OTE pending candidates for the same symbol on consecutive autopilot ticks', async () => {
        clearOtePendingCandidates();
        const mockSignals = [
          { rawSymbol: 'BTC/USDT', signal: 'LONG', aiScore: 98, price: 100, type: 'SAR', volumeSpike: 2.0, volume24h: 500000 }
        ];

        const { deps } = createMockAutopilotDeps({
          getGlobalSettings: () => ({
            isAutopilotEnabled: true,
            isOteEntryEnabled: true,
            tradingMode: 'virtual',
            tradingExecutionMode: 'auto',
            autopilotAggressiveness: 'aggressive',
            allowedTradingDirections: 'BOTH',
            maxActivePositionsVirtual: 6,
            maxSameDirectionPositions: 3,
            isCommitteeConsensusCheckEnabled: false
          }),
          getGlobalTrueOhlcv: () => ({
            'BTCUSDT': { localLow5m: 90, localHigh5m: 110 }
          }),
          isCircuitBreakerActive: () => false,
          getCacheSignals: () => ({
            data: mockSignals,
            lastUpdated: Date.now(),
            marketRegime: 'RANGING',
            marketHealth: 80,
            btcTrend24h: 0.5
          })
        });

        await runAutopilotAndVirtualTradeEntry(deps);
        await runAutopilotAndVirtualTradeEntry(deps);

        expect(getOtePendingCandidates()).toHaveLength(1);
        clearOtePendingCandidates();
      });

      it('rejects signals with matchedPattern None or type Флэт even when 24h volume is high', async () => {
        const executeMainVirtualAutoEntry = vi.fn(async (params) => ({
          executed: true,
          status: 'OPEN',
          trade: { id: 'VT-SHOULD-NOT-OPEN', symbol: params.symbol }
        }));

        const { deps } = createMockAutopilotDeps({
          executeMainVirtualAutoEntry,
          getCacheSignals: () => ({
            data: [
              { rawSymbol: 'ETH/USDT', signal: 'SHORT', aiScore: 95, price: 3000, type: 'Флэт', matchedPattern: 'None', volumeSpike: 2.5, volume24h: 5000000 }
            ],
            lastUpdated: Date.now(),
            marketRegime: 'RANGING',
            marketHealth: 80,
            btcTrend24h: 0.5
          })
        });

        await runAutopilotAndVirtualTradeEntry(deps);
        expect(executeMainVirtualAutoEntry).not.toHaveBeenCalled();
      });

      it('does NOT increment opened|auto_entry_virtual_success when saveTradeDB fails', async () => {
        resetFunnelForTest();
        const { deps } = createMockAutopilotDeps({
          saveTradeDB: vi.fn().mockRejectedValue(new Error('SQLITE_BUSY')),
          getCacheSignals: () => ({
            data: [
              { rawSymbol: 'BTC/USDT', signal: 'LONG', aiScore: 95, price: 60000, type: 'SAR REVERSAL', matchedPattern: 'SAR Reversal', volumeSpike: 2.0, volume24h: 500000 }
            ],
            lastUpdated: Date.now(),
            marketRegime: 'RANGING',
            marketHealth: 80,
            btcTrend24h: 0.5
          })
        });

        await runAutopilotAndVirtualTradeEntry(deps);
        const funnel = getFunnelData(1);
        expect(funnel.aggregated['opened|auto_entry_virtual_success'] || 0).toBe(0);
        expect(funnel.aggregated['opened_error|save_trade_db_failed']).toBe(1);
        resetFunnelForTest();
      });

      it('blocks BTC candidate entry when full-cycle BTC updatedAt is stale even if btcFreshnessFastLoopEnabled keeps regimeUpdatedAt fresh, while still allowing ETH', async () => {
        resetFunnelForTest();
        const now = Date.now();
        const executeMainVirtualAutoEntry = vi.fn(async (params) => ({
          executed: true,
          status: 'OPEN',
          trade: { id: `VT-${params.symbol}`, symbol: params.symbol, side: 'LONG', status: 'OPEN' }
        }));

        const { deps } = createMockAutopilotDeps({
          executeMainVirtualAutoEntry,
          getGlobalSettings: () => ({
            isAutopilotEnabled: true,
            tradingMode: 'virtual',
            tradingExecutionMode: 'auto',
            autopilotAggressiveness: 'aggressive',
            allowedTradingDirections: 'BOTH',
            maxActivePositionsVirtual: 6,
            maxSameDirectionPositions: 3,
            virtualBalance: 1000,
            isCommitteeConsensusCheckEnabled: false,
            btcFreshnessFastLoopEnabled: true,
            staleDataPauseSec: 300
          }),
          getGlobalTrueOhlcv: () => ({
            BTCUSDT: { updatedAt: now - 450_000, regimeUpdatedAt: now - 10_000 },
            ETHUSDT: { updatedAt: now - 10_000 }
          }),
          getCacheSignals: () => ({
            data: [
              { rawSymbol: 'BTC/USDT', signal: 'LONG', aiScore: 98, price: 60000, type: 'SAR REVERSAL', matchedPattern: 'SAR Reversal', volumeSpike: 2.0, volume24h: 500000 },
              { rawSymbol: 'ETH/USDT', signal: 'LONG', aiScore: 95, price: 3000, type: 'SAR REVERSAL', matchedPattern: 'SAR Reversal', volumeSpike: 2.0, volume24h: 500000 }
            ],
            lastUpdated: now,
            marketRegime: 'RANGING',
            marketHealth: 80,
            btcTrend24h: 0.5
          })
        });

        await runAutopilotAndVirtualTradeEntry(deps);
        const calledSymbols = executeMainVirtualAutoEntry.mock.calls.map(([p]: any[]) => p.symbol);
        expect(calledSymbols).not.toContain('BTC/USDT');
        expect(calledSymbols).toContain('ETH/USDT');
        const funnel = getFunnelData(1);
        expect(funnel.aggregated['stale_data|stale_btc_candidate_ohlcv']).toBe(1);
        resetFunnelForTest();
      });

      it('does NOT reject candidate on low p (< 0.32) when requireModelMaturity=true and model is immature', async () => {
        resetFunnelForTest();
        const executeMainVirtualAutoEntry = vi.fn(async (params) => ({
          executed: true,
          status: 'OPEN',
          trade: { id: `VT-${params.symbol}`, symbol: params.symbol, side: 'LONG', status: 'OPEN' }
        }));

        const { deps } = createMockAutopilotDeps({
          executeMainVirtualAutoEntry,
          calculateConfidenceProbability: vi.fn(() => ({ p: 0.15, features: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] })),
          getGlobalSettings: () => ({
            isAutopilotEnabled: true,
            tradingMode: 'virtual',
            tradingExecutionMode: 'auto',
            autopilotAggressiveness: 'aggressive',
            allowedTradingDirections: 'BOTH',
            maxActivePositionsVirtual: 6,
            maxSameDirectionPositions: 3,
            virtualBalance: 1000,
            isCommitteeConsensusCheckEnabled: false,
            requireModelMaturity: true,
            modelMinSamplesForAdjustment: 100
          }),
          getVirtualTrades: () => [],
          getCacheSignals: () => ({
            data: [
              { rawSymbol: 'SOL/USDT', signal: 'LONG', aiScore: 92, price: 150, type: 'SAR REVERSAL', matchedPattern: 'SAR Reversal', volumeSpike: 2.0, volume24h: 500000 }
            ],
            lastUpdated: Date.now(),
            marketRegime: 'RANGING',
            marketHealth: 80,
            btcTrend24h: 0.5
          })
        });

        await runAutopilotAndVirtualTradeEntry(deps);
        expect(executeMainVirtualAutoEntry).toHaveBeenCalledTimes(1);
        resetFunnelForTest();
      });
    });
  });
});
