import { describe, it, expect, vi, beforeEach } from 'vitest';
import { manageActiveTrades, VirtualTradeEngineDependencies } from './virtualTradeEngine.ts';
import { executeRuleBasedTradeFallback, runAiExpertTraderLoop, ExpertAdvisorDependencies } from './expertAdvisorService.ts';
import { addOtePendingCandidate, clearOtePendingCandidates, getOtePendingCandidates } from './oteVirtualQueue.ts';

describe('virtualTradeEngine service', () => {
  let mockDeps: VirtualTradeEngineDependencies;
  let sampleTrade: any;
  let savedTrades: any[] = [];
  let signalsEmitted = false;

  beforeEach(() => {
    savedTrades = [];
    signalsEmitted = false;
    clearOtePendingCandidates();

    sampleTrade = {
      id: 'trade_test_1',
      symbol: 'BTC/USDT',
      side: 'SHORT',
      entryPrice: 65000,
      currentPrice: 65000,
      amount: 100,
      leverage: 10,
      status: 'OPEN',
      openTime: Date.now() - 60000,
      stopLoss: 66000,
      takeProfit: 63000,
      tpStages: [
        { ratio: 0.5, pricePct: 2.0, targetPrice: 63700, executed: false }
      ],
      gridOrders: [
        { price: 65500, amount: 50, executed: false }
      ]
    };

    mockDeps = {
      getVirtualTrades: () => [sampleTrade],
      getGlobalSettings: () => ({ isAiPartialCloseRealEnabled: true }),
      getGlobalCcxtTickers: () => ({
        weex: {
          'BTC/USDT': { last: 65000, bid: 64995, ask: 65005, close: 65000 }
        }
      }),
      getWsTickers: () => ({}),
      getGlobalTrueOhlcv: () => ({
        BTCUSDT: {
          rsi1m: 55,
          rsi15m: 52,
          volumeSpike: 1.0
        }
      }),
      getGlobalMarketPulse: () => ({ sentiment: 'NEUTRAL', bias: 50 }),
      getAiKnowledgeBase: () => [],
      getVirtualBalance: () => 1000,
      setVirtualBalance: vi.fn(),
      getStartOfDayRealBalance: () => 1000,
      setStartOfDayRealBalance: vi.fn(),
      getStartOfWeekBalance: () => 1000,
      setStartOfWeekBalance: vi.fn(),
      isCircuitBreakerActive: () => false,
      triggerCircuitBreaker: vi.fn(),
      getCcxtClient: vi.fn(),
      fetchCachedRealBalance: vi.fn(),
      saveTradeDB: vi.fn(async (t) => { savedTrades.push(t); }),
      saveBalanceDB: vi.fn(),
      saveKnowledgeDB: vi.fn(),
      sendTelegramMessage: vi.fn(),
      emitSignalsUpdated: vi.fn(() => { signalsEmitted = true; }),
      executeRealCloseOnExchange: vi.fn(),
      executeRealPartialCloseOnExchange: vi.fn(),
      executeRealOpenOnExchange: vi.fn(),
      setRealTradeSlTpOnExchange: vi.fn().mockResolvedValue(true),
      runAiGeneration: vi.fn().mockResolvedValue({ text: '{}' })
    };
  });

  it('updates current price from ticker and calculates PnL correctly', async () => {
    mockDeps.getGlobalCcxtTickers = () => ({
      weex: {
        'BTC/USDT': { last: 64000, bid: 63990, ask: 64010, close: 64000 }
      }
    });

    await manageActiveTrades(mockDeps);

    expect(sampleTrade.currentPrice).toBe(64000);
    expect(mockDeps.emitSignalsUpdated).toHaveBeenCalled();
  });

  it('triggers Stop Loss when price exceeds SL for duration', async () => {
    mockDeps.getGlobalCcxtTickers = () => ({
      weex: {
        'BTC/USDT': { last: 66500, bid: 66490, ask: 66510, close: 66500 }
      }
    });

    sampleTrade.slViolationSeconds = 10; // Already in violation
    await manageActiveTrades(mockDeps);

    expect(sampleTrade.status).toBe('CLOSED');
    expect(sampleTrade.closeReason).toContain('стоп-лосс');
    expect(mockDeps.saveTradeDB).toHaveBeenCalled();
    expect(mockDeps.sendTelegramMessage).toHaveBeenCalledWith(expect.stringContaining('Watchdog (PAPER)'));
  });

  it('keeps single-trade Gemini learning as a non-executable observation without mutating active rules', async () => {
    const activeRule = {
      id: 'active-legacy', text: 'Existing rule', impact: 4, successRate: 0.6, usageCount: 10
    };
    const knowledgeBase = [activeRule];
    mockDeps.getAiKnowledgeBase = () => knowledgeBase;
    mockDeps.getGlobalSettings = () => ({ perTradeRuleLearning: true });
    mockDeps.runAiGeneration = vi.fn().mockResolvedValue({
      text: JSON.stringify({ evaluation: 'Gemini observation', learnedRule: 'Hypothesis requiring OOS validation' })
    });
    mockDeps.getGlobalCcxtTickers = () => ({
      weex: { 'BTC/USDT': { last: 66500, bid: 66490, ask: 66510, close: 66500 } }
    });
    sampleTrade.slViolationSeconds = 10;
    sampleTrade.matchedRuleIds = ['active-legacy'];

    await manageActiveTrades(mockDeps);
    await vi.waitFor(() => expect(sampleTrade.aiEvaluation).toBe('Gemini observation'));

    expect(knowledgeBase).toEqual([{
      id: 'active-legacy', text: 'Existing rule', impact: 4, successRate: 0.6, usageCount: 10
    }]);
    expect(mockDeps.saveKnowledgeDB).not.toHaveBeenCalled();
    expect(sampleTrade.learningDisposition).toBe('OBSERVATION_ONLY_NO_SINGLE_TRADE_RULE_ACTIVATION');
    expect(sampleTrade.aiEvaluationSource).toBe('GEMINI');
    expect(sampleTrade.aiEvaluationIsFallback).toBe(false);
  });

  it('labels deterministic post-trade fallback as fallback and never creates an active single-trade rule', async () => {
    const knowledgeBase: any[] = [];
    mockDeps.getAiKnowledgeBase = () => knowledgeBase;
    mockDeps.getGlobalSettings = () => ({ perTradeRuleLearning: true });
    mockDeps.runAiGeneration = vi.fn().mockRejectedValue(new Error('503 overloaded'));
    mockDeps.getGlobalCcxtTickers = () => ({
      weex: { 'BTC/USDT': { last: 66500, bid: 66490, ask: 66510, close: 66500 } }
    });
    sampleTrade.slViolationSeconds = 10;

    await manageActiveTrades(mockDeps);
    await vi.waitFor(() => expect(sampleTrade.aiEvaluationSource).toBe('DETERMINISTIC_RULE_BASED_FALLBACK'));

    expect(knowledgeBase).toEqual([]);
    expect(mockDeps.saveKnowledgeDB).not.toHaveBeenCalled();
    expect(sampleTrade.aiEvaluationIsFallback).toBe(true);
    expect(sampleTrade.learningDisposition).toBe('OBSERVATION_ONLY_NO_SINGLE_TRADE_RULE_ACTIVATION');
  });

  it('prevents premature STOP_LOSS close on initial wick ticks when slViolationSeconds < required duration', async () => {
    mockDeps.getGlobalCcxtTickers = () => ({
      weex: {
        'BTC/USDT': { last: 66500, bid: 66490, ask: 66510, close: 66500 }
      }
    });

    sampleTrade.slViolationSeconds = 0;
    await manageActiveTrades(mockDeps);

    // Tick 1: anti-wick timer increments once to 1, trade MUST stay OPEN (< 5s threshold for virtual)
    expect(sampleTrade.slViolationSeconds).toBe(1);
    expect(sampleTrade.status).toBe('OPEN');

    // If price recovers back inside SL, timer resets to 0
    mockDeps.getGlobalCcxtTickers = () => ({
      weex: {
        'BTC/USDT': { last: 65800, bid: 65795, ask: 65805, close: 65800 }
      }
    });
    await manageActiveTrades(mockDeps);
    expect(sampleTrade.slViolationSeconds).toBe(0);
    expect(sampleTrade.status).toBe('OPEN');
  });

  it('executes DCA grid order when price crosses grid level', async () => {
    mockDeps.getGlobalCcxtTickers = () => ({
      weex: {
        'BTC/USDT': { last: 65600, bid: 65590, ask: 65610, close: 65600 }
      }
    });

    await manageActiveTrades(mockDeps);

    expect(sampleTrade.gridOrders[0].executed).toBe(true);
    expect(sampleTrade.amount).toBe(150);
    expect(sampleTrade.entryPrice).toBeGreaterThan(65000);
  });

  it('blocks DCA when price is within 0.5% of Stop Loss', async () => {
    // SL is 66000. 0.5% before SL is 65670. Setting price to 65700 (within 0.5% of SL).
    mockDeps.getGlobalCcxtTickers = () => ({
      weex: {
        'BTC/USDT': { last: 65700, bid: 65690, ask: 65710, close: 65700 }
      }
    });

    await manageActiveTrades(mockDeps);

    // Grid order must NOT be executed because price is in the SL danger zone
    expect(sampleTrade.gridOrders[0].executed).toBe(false);
    expect(sampleTrade.amount).toBe(100);
  });

  it('enforces 1.5x margin cap on DCA averaging', async () => {
    // Initial amount 100 -> 1.5x cap is 150.
    // If trade amount is already 145 and next grid is 50, it should be clamped to 5
    sampleTrade.initialAmount = 100;
    sampleTrade.amount = 145;
    sampleTrade.gridOrders = [
      { price: 65500, amount: 50, executed: false }
    ];

    mockDeps.getGlobalCcxtTickers = () => ({
      weex: {
        'BTC/USDT': { last: 65550, bid: 65540, ask: 65560, close: 65550 }
      }
    });

    await manageActiveTrades(mockDeps);

    expect(sampleTrade.gridOrders[0].executed).toBe(true);
    expect(sampleTrade.amount).toBe(150); // Capped at exactly 150 (1.5x)
  });

  it('moves Stop Loss to break-even after DCA when position recovers', async () => {
    sampleTrade.dcaAveraged = true;
    sampleTrade.entryPrice = 65200; // Averaged entry price
    sampleTrade.dcaBreakEvenPrice = 65200;
    sampleTrade.stopLoss = 66000; // Original loss SL

    // Price recovers past entry (for SHORT, price falls below entry to 65100)
    mockDeps.getGlobalCcxtTickers = () => ({
      weex: {
        'BTC/USDT': { last: 65100, bid: 65090, ask: 65110, close: 65100 }
      }
    });

    await manageActiveTrades(mockDeps);

    // Stop Loss must be adjusted to break-even (~65200 * 0.9995)
    expect(sampleTrade.stopLoss).toBeLessThanOrEqual(65200);
    expect(sampleTrade.dcaBreakEvenSet).toBe(true);
    expect(sampleTrade.isProtected).toBe(true);
  });

  it('processes filled OTE candidates in manageActiveTrades watchdog loop', async () => {
    const executeVirtualEntry = vi.fn();
    addOtePendingCandidate({
      id: 'ote_cand_1',
      symbol: 'BTC/USDT',
      zoneLow: 64000,
      zoneHigh: 64500,
      startedAtMs: Date.now(),
      context: { executeVirtualEntry }
    });

    mockDeps.getGlobalCcxtTickers = () => ({
      weex: {
        'BTC/USDT': { last: 64200 }
      }
    });

    await manageActiveTrades(mockDeps);

    expect(executeVirtualEntry).toHaveBeenCalledWith(64200);
    expect(getOtePendingCandidates().length).toBe(0);
  });

  it('handles timed out candidates in manageActiveTrades watchdog loop without executing them', async () => {
    const executeVirtualEntry = vi.fn();
    addOtePendingCandidate({
      id: 'ote_cand_timeout',
      symbol: 'BTC/USDT',
      zoneLow: 64000,
      zoneHigh: 64500,
      startedAtMs: Date.now() - 300000, // 5 min ago (exceeds default timeout)
      context: { executeVirtualEntry }
    });

    mockDeps.getGlobalCcxtTickers = () => ({
      weex: {
        'BTC/USDT': { last: 65000 }
      }
    });

    await manageActiveTrades(mockDeps);

    expect(executeVirtualEntry).not.toHaveBeenCalled();
    expect(getOtePendingCandidates().length).toBe(0);
  });

  it('safely handles candidates without context or executeVirtualEntry function without crashing', async () => {
    addOtePendingCandidate({
      id: 'ote_cand_bad',
      symbol: 'BTC/USDT',
      zoneLow: 64000,
      zoneHigh: 64500,
      startedAtMs: Date.now(),
      context: {}
    });

    mockDeps.getGlobalCcxtTickers = () => ({
      weex: {
        'BTC/USDT': { last: 64200 }
      }
    });

    await expect(manageActiveTrades(mockDeps)).resolves.not.toThrow();
    expect(getOtePendingCandidates().length).toBe(0);
  });
});

describe('expertAdvisorService', () => {
  it('executes rule-based fallback DCA in drawdown', async () => {
    const trade: any = {
      id: 'trade_fallback_1',
      symbol: 'ETH/USDT',
      side: 'SHORT',
      entryPrice: 3000,
      amount: 100,
      leverage: 5,
      status: 'OPEN',
      mode: 'AUTO',
      history: []
    };

    const saved: any[] = [];
    const emitted: string[] = [];

    const deps: ExpertAdvisorDependencies = {
      getVirtualTrades: () => [trade],
      getGlobalSettings: () => ({ isAiExpertTraderEnabled: true }),
      getGlobalCcxtTickers: () => ({}),
      getGlobalTrueOhlcv: () => ({
        ETHUSDT: { isSarBearishFlipped15m: true, rsi15m: 72 }
      }),
      getAiKnowledgeBase: () => [],
      getVirtualBalance: () => 500,
      readLocalDB: () => ({ retrospectiveMemory: [] }),
      saveTradeDB: vi.fn(async (t) => { saved.push(t); }),
      emitSignalsUpdated: vi.fn(() => { emitted.push('signals_updated'); }),
      sendTelegramMessage: vi.fn(),
      executeRealCloseOnExchange: vi.fn(),
      executeRealPartialCloseOnExchange: vi.fn(),
      executeRealOpenOnExchange: vi.fn(),
      setRealTradeSlTpOnExchange: vi.fn().mockResolvedValue(true),
      runAiGeneration: vi.fn()
    };

    // Current price 3080 (+2.67% against short, pnl -13.3%)
    await executeRuleBasedTradeFallback(trade, 3080, -13.3, -13.3, 500, false, deps);

    expect(trade.amount).toBe(150); // 100 + 50
    expect(trade.lastAiAction).toBe('DCA');
    expect(deps.saveTradeDB).toHaveBeenCalled();
    expect(deps.emitSignalsUpdated).toHaveBeenCalled();
  });

  it('throttles repeated rule-based HOLD evaluations while AI is unavailable', async () => {
    const trade: any = {
      id: 'trade_fallback_hold_1',
      symbol: 'BTC/USDT:USDT',
      side: 'LONG',
      entryPrice: 65000,
      amount: 10,
      leverage: 5,
      status: 'OPEN',
      mode: 'AUTO',
      openTime: Date.now() - 120000,
      stopLoss: 63000,
      takeProfit: 67000,
      history: [{ time: Date.now() - 120000, type: 'OPEN', price: 65000, amount: 10 }]
    };

    const deps: ExpertAdvisorDependencies = {
      getVirtualTrades: () => [trade],
      getGlobalSettings: () => ({ isAiExpertTraderEnabled: true, aiExpertTraderInterval: 120000 }),
      getGlobalCcxtTickers: () => ({ weex: { 'BTC/USDT:USDT': { last: 65000 } } }),
      getGlobalTrueOhlcv: () => ({ BTCUSDT: { rsi15m: 50 } }),
      getAiKnowledgeBase: () => [],
      getVirtualBalance: () => 500,
      readLocalDB: () => ({ retrospectiveMemory: [] }),
      saveTradeDB: vi.fn(async () => {}),
      emitSignalsUpdated: vi.fn(),
      sendTelegramMessage: vi.fn(),
      executeRealCloseOnExchange: vi.fn(),
      executeRealPartialCloseOnExchange: vi.fn(),
      executeRealOpenOnExchange: vi.fn(),
      setRealTradeSlTpOnExchange: vi.fn().mockResolvedValue(true),
      runAiGeneration: vi.fn().mockResolvedValue({ isFallback: true, fallbackReason: '429 RESOURCE_EXHAUSTED' })
    };

    await runAiExpertTraderLoop(deps);
    await runAiExpertTraderLoop(deps);

    expect(trade.lastAiCheck).toEqual(expect.any(Number));
    expect(deps.runAiGeneration).toHaveBeenCalledTimes(1);
    expect(deps.saveTradeDB).toHaveBeenCalledTimes(1);
    expect(deps.emitSignalsUpdated).toHaveBeenCalledTimes(1);
  });

  it('skips AI evaluation and time-stop when no WEEX ticker exists instead of using entryPrice', async () => {
    const trade: any = {
      id: 'trade_no_quote_1',
      symbol: 'HYPE/USDT:USDT',
      side: 'LONG',
      entryPrice: 58.752,
      amount: 7,
      leverage: 2,
      status: 'OPEN',
      mode: 'AUTO',
      openTime: Date.now() - 12 * 3600000,
      history: [{ time: Date.now() - 12 * 3600000, type: 'OPEN', price: 58.752, amount: 7 }]
    };
    const deps: ExpertAdvisorDependencies = {
      getVirtualTrades: () => [trade],
      getGlobalSettings: () => ({
        isAiExpertTraderEnabled: true,
        enableStagnationTimeout: true,
        timeoutStagnationHours: 8,
        maxStagnationPnlPct: 0.5
      }),
      getGlobalCcxtTickers: () => ({}),
      getGlobalTrueOhlcv: () => ({}),
      getAiKnowledgeBase: () => [],
      getVirtualBalance: () => 500,
      readLocalDB: () => ({ retrospectiveMemory: [] }),
      saveTradeDB: vi.fn(async () => {}),
      emitSignalsUpdated: vi.fn(),
      sendTelegramMessage: vi.fn(),
      executeRealCloseOnExchange: vi.fn(),
      executeRealPartialCloseOnExchange: vi.fn(),
      executeRealOpenOnExchange: vi.fn(),
      setRealTradeSlTpOnExchange: vi.fn().mockResolvedValue(true),
      runAiGeneration: vi.fn()
    };

    await runAiExpertTraderLoop(deps);

    expect(deps.runAiGeneration).not.toHaveBeenCalled();
    expect(deps.saveTradeDB).not.toHaveBeenCalled();
    expect(deps.emitSignalsUpdated).not.toHaveBeenCalled();
    expect(trade.manualCloseRequested).toBeUndefined();
    expect(trade.lastAiAction).toBeUndefined();
    expect(trade.status).toBe('OPEN');
  });
  const makeRealPartialDeps = (
    trade: any,
    settings: Record<string, any>,
    partialClose: ExpertAdvisorDependencies['executeRealPartialCloseOnExchange']
  ): ExpertAdvisorDependencies => ({
    getVirtualTrades: () => [trade],
    getGlobalSettings: () => ({ isAiExpertTraderEnabled: true, ...settings }),
    getGlobalCcxtTickers: () => ({
      weex: { 'BTC/USDT': { last: 110, close: 110, timestamp: Date.now() } }
    }),
    getGlobalTrueOhlcv: () => ({ BTCUSDT: { rsi1m: 50, rsi15m: 50 } }),
    getAiKnowledgeBase: () => [],
    getVirtualBalance: () => 1000,
    readLocalDB: () => ({ retrospectiveMemory: [] }),
    saveTradeDB: vi.fn(async () => {}),
    emitSignalsUpdated: vi.fn(),
    sendTelegramMessage: vi.fn(),
    executeRealCloseOnExchange: vi.fn(),
    executeRealPartialCloseOnExchange: partialClose,
    executeRealOpenOnExchange: vi.fn(),
    setRealTradeSlTpOnExchange: vi.fn().mockResolvedValue(true),
    runAiGeneration: vi.fn()
  });

  it('honours REAL partial-close disable and never accounts an explicitly failed fallback close', async () => {
    for (const scenario of ['DISABLED', 'ENABLED', 'FAILED'] as const) {
      const trade: any = {
        id: `real_rule_partial_${scenario}`,
        symbol: 'BTC/USDT',
        side: 'LONG',
        entryPrice: 100,
        amount: 100,
        margin: 100,
        leverage: 1,
        status: 'OPEN',
        mode: 'MANUAL',
        isReal: true,
        history: [],
        tpStages: [{ targetPnlPct: 8, closeRatio: 0.5, executed: false }]
      };
      const partialClose = vi.fn().mockResolvedValue(
        scenario === 'FAILED'
          ? { success: false, error: 'NOT_EXECUTED' }
          : { success: true, data: { price: 110 } }
      );
      const deps = makeRealPartialDeps(
        trade,
        { isAiPartialCloseRealEnabled: scenario !== 'DISABLED' },
        partialClose
      );

      await executeRuleBasedTradeFallback(trade, 110, 10, 10, 1000, false, deps);

      if (scenario === 'DISABLED') {
        expect(partialClose).not.toHaveBeenCalled();
        expect(trade.amount).toBe(100);
        expect(trade.history.filter((h: any) => h.type === 'CLOSE')).toHaveLength(0);
      } else if (scenario === 'FAILED') {
        expect(partialClose).toHaveBeenCalledTimes(1);
        expect(trade.amount).toBe(100);
        expect(trade.history.filter((h: any) => h.type === 'CLOSE')).toHaveLength(0);
      } else {
        expect(partialClose).toHaveBeenCalledTimes(1);
        expect(trade.amount).toBe(50);
        expect(trade.history.filter((h: any) => h.type === 'CLOSE')).toHaveLength(1);
      }
    }
  });

  it('does not execute an AI-requested REAL partial close while the dedicated permission is disabled', async () => {
    const trade: any = {
      id: 'real_ai_partial_disabled',
      symbol: 'BTC/USDT',
      side: 'LONG',
      entryPrice: 100,
      amount: 100,
      margin: 100,
      leverage: 1,
      status: 'OPEN',
      mode: 'AUTO',
      isReal: true,
      openTime: Date.now() - 120000,
      history: [{ time: Date.now() - 120000, type: 'OPEN', price: 100, amount: 100 }]
    };
    const partialClose = vi.fn();
    const deps = makeRealPartialDeps(trade, { isAiPartialCloseRealEnabled: false }, partialClose);
    deps.runAiGeneration = vi.fn().mockResolvedValue({
      text: JSON.stringify({
        action: 'PARTIAL_CLOSE',
        partialCloseRatio: 0.5,
        advice: 'Mocked test decision',
        newSl: null,
        newTp: null,
        dcaMultiplier: null,
        reasonCategory: 'PROFIT_SECURED'
      })
    });

    await runAiExpertTraderLoop(deps);

    expect(deps.runAiGeneration).toHaveBeenCalledTimes(1);
    expect(partialClose).not.toHaveBeenCalled();
    expect(trade.amount).toBe(100);
    expect(trade.history.filter((h: any) => h.type === 'CLOSE')).toHaveLength(0);
  });
});

describe('P0-2 manageActiveTrades fail-closed real full & partial close', () => {
  const makeRealTrade = (overrides: Record<string, any> = {}): any => ({
    id: 'rt_p02_1',
    symbol: 'BTC/USDT',
    side: 'SHORT',
    entryPrice: 65000,
    currentPrice: 63000,
    amount: 100,
    initialAmount: 100,
    margin: 100,
    initialMargin: 100,
    leverage: 10,
    status: 'OPEN',
    isReal: true,
    exchangeOrderId: 'entry-ord-keep-1',
    openTime: Date.now() - 60000,
    stopLoss: 66000,
    takeProfit: 63500, // currentPrice 63000 hits TP for SHORT full close
    history: [{ time: Date.now() - 60000, type: 'OPEN', price: 65000, amount: 100 }],
    ...overrides
  });

  const makeDeps = (trade: any, overrides: Partial<VirtualTradeEngineDependencies> = {}): VirtualTradeEngineDependencies => ({
    getVirtualTrades: () => [trade],
    getGlobalSettings: () => ({ isAiPartialCloseRealEnabled: true }),
    getGlobalCcxtTickers: () => ({
      weex: {
        'BTC/USDT': { last: trade.currentPrice ?? 63000, bid: 62995, ask: 63005, close: trade.currentPrice ?? 63000, timestamp: Date.now() }
      }
    }),
    getWsTickers: () => ({}),
    getGlobalTrueOhlcv: () => ({ BTCUSDT: { rsi1m: 50, rsi15m: 50, volumeSpike: 1.0 } }),
    getGlobalMarketPulse: () => ({ sentiment: 'NEUTRAL', bias: 50 }),
    getAiKnowledgeBase: () => [],
    getVirtualBalance: () => 1000,
    setVirtualBalance: vi.fn(),
    getStartOfDayRealBalance: () => 1000,
    setStartOfDayRealBalance: vi.fn(),
    getStartOfWeekBalance: () => 1000,
    setStartOfWeekBalance: vi.fn(),
    isCircuitBreakerActive: () => false,
    triggerCircuitBreaker: vi.fn(),
    getCcxtClient: vi.fn(),
    fetchCachedRealBalance: vi.fn(),
    saveTradeDB: vi.fn(async () => {}),
    saveBalanceDB: vi.fn(),
    saveKnowledgeDB: vi.fn(),
    sendTelegramMessage: vi.fn(),
    emitSignalsUpdated: vi.fn(),
    executeRealCloseOnExchange: vi.fn(),
    executeRealPartialCloseOnExchange: vi.fn(),
    executeRealOpenOnExchange: vi.fn(),
    setRealTradeSlTpOnExchange: vi.fn().mockResolvedValue(true),
    runAiGeneration: vi.fn().mockResolvedValue({ text: '{}' }),
    ...overrides
  });

  it('13. Full real res.success=false leaves trade OPEN without closeTime/PnL/history/AI', async () => {
    const trade = makeRealTrade();
    const deps = makeDeps(trade, {
      executeRealCloseOnExchange: vi.fn().mockResolvedValue({
        executionState: 'NOT_EXECUTED',
        success: false,
        needsReconciliation: false,
        reason: 'REAL_TRADING_DISABLED',
        error: 'Real trading disabled'
      })
    });

    await manageActiveTrades(deps);

    expect(trade.status).toBe('OPEN');
    expect(trade.closeTime).toBeUndefined();
    expect(trade.closePrice).toBeUndefined();
    expect(trade.pnl).toBeUndefined();
    expect(trade.outcome).toBeUndefined();
    expect(trade.history.filter((h: any) => h.type === 'CLOSE')).toHaveLength(0);
    expect(deps.runAiGeneration).not.toHaveBeenCalled();
    expect(trade.isClosing).toBe(false);
    expect(trade.exchangeOrderId).toBe('entry-ord-keep-1');
  });

  it('14. Full real exception leaves trade OPEN with reconciliation flags and no closeTime/PnL/AI', async () => {
    const trade = makeRealTrade();
    const deps = makeDeps(trade, {
      executeRealCloseOnExchange: vi.fn().mockRejectedValue(new Error('ETIMEDOUT closing'))
    });

    await manageActiveTrades(deps);

    expect(trade.status).toBe('OPEN');
    expect((trade as any).closeState).toBe('OPEN_UNKNOWN');
    expect((trade as any).needsReconciliation).toBe(true);
    expect((trade as any).closeNeedsReconciliation).toBe(true);
    expect(trade.closeTime).toBeUndefined();
    expect(trade.pnl).toBeUndefined();
    expect(trade.history.filter((h: any) => h.type === 'CLOSE')).toHaveLength(0);
    expect(deps.runAiGeneration).not.toHaveBeenCalled();
    expect(trade.isClosing).toBe(false);
  });

  it('15. Full real malformed success sets closeState=OPEN_UNKNOWN while trade.status=OPEN and needsReconciliation=true', async () => {
    const trade = makeRealTrade();
    const deps = makeDeps(trade, {
      executeRealCloseOnExchange: vi.fn().mockResolvedValue({
        success: true,
        data: { id: 'close-malformed', price: 63000 }
      })
    });

    await manageActiveTrades(deps);

    expect(trade.status).toBe('OPEN');
    expect((trade as any).closeState).toBe('OPEN_UNKNOWN');
    expect((trade as any).needsReconciliation).toBe(true);
    expect((trade as any).closeNeedsReconciliation).toBe(true);
    expect(trade.closeTime).toBeUndefined();
    expect(trade.history.filter((h: any) => h.type === 'CLOSE')).toHaveLength(0);
  });

  it('15b. Missing, non-finite or non-numeric remainingContracts keeps real trade OPEN_UNKNOWN without close accounting', async () => {
    for (const [index, remainingContracts] of [undefined, null, Number.NaN, '0'].entries()) {
      const trade = makeRealTrade({ id: `rt_unproven_remaining_${index}` });
      const deps = makeDeps(trade, {
        executeRealCloseOnExchange: vi.fn().mockResolvedValue({
          executionState: 'CONFIRMED_FULL_CLOSE',
          success: true,
          orderId: `close-unproven-remaining-${index}`,
          closePrice: 63111.5,
          filledContracts: 2,
          remainingContracts,
          needsReconciliation: false
        })
      });

      await manageActiveTrades(deps);

      expect(trade.status).toBe('OPEN');
      expect((trade as any).closeState).toBe('OPEN_UNKNOWN');
      expect((trade as any).needsReconciliation).toBe(true);
      expect((trade as any).closeNeedsReconciliation).toBe(true);
      expect(trade.closeTime).toBeUndefined();
      expect(trade.closePrice).toBeUndefined();
      expect(trade.pnl).toBeUndefined();
      expect(trade.history.filter((h: any) => h.type === 'CLOSE')).toHaveLength(0);
    }
  });

  it('16. Confirmed full close preserves actual fill lineage and calculates net from sanitized entry/close evidence', async () => {
    const trade = makeRealTrade({
      entryExecution: {
        orderId: 'entry-ord-keep-1', fillCount: 1, filledContracts: 2,
        averageFillPrice: 65000, firstFillAt: Date.now() - 60000, lastFillAt: Date.now() - 60000,
        notionalUsd: 130000, notionalStatus: 'CONFIRMED', feeUsd: 0.13, feeStatus: 'CONFIRMED',
        raw: { apiSecret: 'LEAK_ENTRY_SECRET' }
      }
    });
    const deps = makeDeps(trade, {
      executeRealCloseOnExchange: vi.fn().mockResolvedValue({
        executionState: 'CONFIRMED_FULL_CLOSE',
        success: true,
        orderId: 'close-ord-confirmed-16',
        closePrice: 63111.5,
        filledContracts: 2,
        remainingContracts: 0,
        needsReconciliation: false,
        closeExecution: {
          orderId: 'close-ord-confirmed-16', fillCount: 1, filledContracts: 2,
          averageFillPrice: 63111.5, firstFillAt: Date.now(), lastFillAt: Date.now(),
          notionalUsd: 126223, notionalStatus: 'CONFIRMED', feeUsd: 0.126223, feeStatus: 'CONFIRMED',
          raw: { apiSecret: 'LEAK_CLOSE_SECRET' }
        }
      })
    });

    await manageActiveTrades(deps);

    expect(trade.status).toBe('CLOSED');
    expect((trade as any).closeState).toBe('CONFIRMED_FULL_CLOSE');
    expect(trade.closePrice).toBe(63111.5);
    expect((trade as any).closePriceSource).toBe('ACTUAL_FILL');
    expect((trade as any).closeOrderId).toBe('close-ord-confirmed-16');
    expect(trade.exchangeOrderId).toBe('entry-ord-keep-1');
    const closeEvent = trade.history.find((h: any) => h.type === 'CLOSE');
    expect(trade.history.filter((h: any) => h.type === 'CLOSE')).toHaveLength(1);
    expect(closeEvent.price).toBe(63111.5);
    expect(closeEvent.pnlSource).toBe('CONFIRMED_NET_FROM_ACTUAL_FILLS');
    expect(closeEvent.realizedPnlUsd).toBeCloseTo(3776.743777, 8);
    expect(trade.pnl).toBeCloseTo(3776.743777, 6);
    expect(trade.grossPnlUsd).toBe(3777);
    expect(trade.feeUsd).toBe(0.256223);
    expect(trade.slippageUsd).toBe(0);
    expect(trade.pnlSource).toBe('CONFIRMED_NET_FROM_ACTUAL_FILLS');
    expect(trade.entryExecution).not.toHaveProperty('raw');
    expect(trade.closeExecution).not.toHaveProperty('raw');
  });

  it('17. Partial res.success=false and exception cause zero local financial mutations', async () => {
    const trade1 = makeRealTrade({
      id: 'rt_partial_fail_1',
      takeProfit: 50000,
      currentPrice: 63500, // hits tpStage 0 (2.0% -> 63700) without full TP
      isExchangeSlTpSynced: true,
      isProtected: true,
      protectionLevel: 2,
      tpStages: [{ closeRatio: 0.5, targetPercent: 2.0, targetPrice: 63700, executed: false }]
    });
    const deps1 = makeDeps(trade1, {
      executeRealPartialCloseOnExchange: vi.fn().mockResolvedValue({
        executionState: 'NOT_EXECUTED',
        success: false,
        needsReconciliation: false,
        reason: 'INSUFFICIENT_POSITION'
      })
    });

    await manageActiveTrades(deps1);
    expect(trade1.tpStages[0].executed).toBe(false);
    expect(trade1.amount).toBe(100);
    expect(trade1.margin).toBe(100);
    expect(trade1.history.filter((h: any) => h.type === 'CLOSE')).toHaveLength(0);
    expect(deps1.setRealTradeSlTpOnExchange).not.toHaveBeenCalled();
    expect(deps1.sendTelegramMessage).not.toHaveBeenCalled();

    const trade2 = makeRealTrade({
      id: 'rt_partial_exc_2',
      takeProfit: 50000,
      currentPrice: 63500,
      isExchangeSlTpSynced: true,
      isProtected: true,
      protectionLevel: 2,
      tpStages: [{ closeRatio: 0.5, targetPercent: 2.0, targetPrice: 63700, executed: false }]
    });
    const deps2 = makeDeps(trade2, {
      executeRealPartialCloseOnExchange: vi.fn().mockRejectedValue(new Error('Network fail'))
    });

    await manageActiveTrades(deps2);
    expect(trade2.tpStages[0].executed).toBe(false);
    expect(trade2.amount).toBe(100);
    expect(trade2.history.filter((h: any) => h.type === 'CLOSE')).toHaveLength(0);
    expect(deps2.sendTelegramMessage).not.toHaveBeenCalled();
  });

  it('18. Partial timeout -> one call, stage not executed, next watchdog tick does NOT send second close order', async () => {
    const trade = makeRealTrade({
      id: 'rt_partial_timeout_18',
      takeProfit: 50000,
      currentPrice: 63500,
      tpStages: [{ closeRatio: 0.5, targetPercent: 2.0, targetPrice: 63700, executed: false }]
    });
    const partialSpy = vi.fn().mockResolvedValue({
      executionState: 'UNKNOWN',
      success: false,
      needsReconciliation: true,
      reason: 'ORDER_OUTCOME_UNKNOWN',
      error: 'ETIMEDOUT'
    });
    const deps = makeDeps(trade, { executeRealPartialCloseOnExchange: partialSpy });

    await manageActiveTrades(deps);
    expect(partialSpy).toHaveBeenCalledTimes(1);
    expect(trade.tpStages[0].executed).toBe(false);
    expect((trade as any).closeNeedsReconciliation).toBe(true);

    // Second watchdog tick must NOT retry the exchange order
    await manageActiveTrades(deps);
    expect(partialSpy).toHaveBeenCalledTimes(1);
  });

  it('19. PENDING close found after restart does not invoke new exchange close order and switches to OPEN_UNKNOWN', async () => {
    const trade = makeRealTrade({
      id: 'rt_restart_pending_19',
      closeState: 'PENDING',
      closeAttemptId: 'prev-attempt-19'
    });
    const closeSpy = vi.fn();
    const partialSpy = vi.fn();
    const deps = makeDeps(trade, {
      executeRealCloseOnExchange: closeSpy,
      executeRealPartialCloseOnExchange: partialSpy
    });

    await manageActiveTrades(deps);

    expect(closeSpy).not.toHaveBeenCalled();
    expect(partialSpy).not.toHaveBeenCalled();
    expect(trade.status).toBe('OPEN');
    expect((trade as any).closeState).toBe('OPEN_UNKNOWN');
    expect((trade as any).needsReconciliation).toBe(true);
    expect((trade as any).closeNeedsReconciliation).toBe(true);
  });

  it('20. Durable saveTradeDB failure before order prevents any exchange close order call', async () => {
    const trade = makeRealTrade({ id: 'rt_durable_fail_20' });
    const closeSpy = vi.fn();
    const deps = makeDeps(trade, {
      saveTradeDB: vi.fn().mockRejectedValue(new Error('DISK_FULL')),
      executeRealCloseOnExchange: closeSpy
    });

    await manageActiveTrades(deps);

    expect(closeSpy).not.toHaveBeenCalled();
    expect(trade.status).toBe('OPEN');
    expect(trade.closeTime).toBeUndefined();
    expect(trade.history.filter((h: any) => h.type === 'CLOSE')).toHaveLength(0);
  });

  it('21. Confirmed partial close applies actual filled ratio and allocates actual entry notional/fee once', async () => {
    const trade = makeRealTrade({
      id: 'rt_partial_actual_21',
      takeProfit: 50000,
      currentPrice: 63500,
      amount: 100,
      margin: 100,
      entryExecution: {
        orderId: 'entry-ord-keep-1', fillCount: 1, filledContracts: 10,
        averageFillPrice: 65000, firstFillAt: Date.now() - 60000, lastFillAt: Date.now() - 60000,
        notionalUsd: 650000, notionalStatus: 'CONFIRMED', feeUsd: 0.65, feeStatus: 'CONFIRMED'
      },
      tpStages: [{ closeRatio: 0.25, targetPercent: 2.0, targetPrice: 63700, executed: false }]
    });
    const partialSpy = vi.fn().mockResolvedValue({
      executionState: 'CONFIRMED_PARTIAL_CLOSE',
      success: true,
      orderId: 'ord-partial-actual-21',
      closePrice: 63600,
      requestedContracts: 2.5,
      filledContracts: 4,
      remainingContracts: 6,
      needsReconciliation: false,
      closeExecution: {
        orderId: 'ord-partial-actual-21', fillCount: 1, filledContracts: 4,
        averageFillPrice: 63600, firstFillAt: Date.now(), lastFillAt: Date.now(),
        notionalUsd: 254400, notionalStatus: 'CONFIRMED', feeUsd: 0.2544, feeStatus: 'CONFIRMED'
      }
    });
    const deps = makeDeps(trade, { executeRealPartialCloseOnExchange: partialSpy });

    await manageActiveTrades(deps);

    expect(partialSpy).toHaveBeenCalledTimes(1);
    expect(trade.tpStages[0].executed).toBe(true);
    // 4 / (4 + 6) = 40% closed instead of requested 25% -> remaining amount = 60
    expect(trade.amount).toBe(60);
    expect(trade.margin).toBe(60);
    expect(trade.history.filter((h: any) => h.type === 'CLOSE')).toHaveLength(1);
    const closeEvent = trade.history.find((h: any) => h.type === 'CLOSE');
    expect(closeEvent.amount).toBe(40);
    expect(closeEvent.price).toBe(63600);
    expect(closeEvent.pnlSource).toBe('CONFIRMED_NET_FROM_ACTUAL_FILLS');
    expect(closeEvent.actualEntryAllocationRatio).toBe(0.4);
    expect(closeEvent.actualEntryNotionalUsd).toBe(260000);
    expect(closeEvent.actualCloseNotionalUsd).toBe(254400);
    expect(closeEvent.actualEntryFeeUsd).toBeCloseTo(0.26, 10);
    expect(closeEvent.actualCloseFeeUsd).toBe(0.2544);
    expect(closeEvent.grossPnlUsd).toBe(5600);
    expect(closeEvent.realizedPnlUsd).toBeCloseTo(5599.4856, 8);
    expect(closeEvent.slippageUsd).toBe(0);
    expect(trade.tpStages[0].closeExecution.orderId).toBe('ord-partial-actual-21');

    // Second tick must not re-execute same stage
    await manageActiveTrades(deps);
    expect(partialSpy).toHaveBeenCalledTimes(1);
  });

  it('22. Virtual/paper close regression continues working cleanly without exchange port calls', async () => {
    const paperTrade = makeRealTrade({
      id: 'virt_reg_22',
      isReal: false,
      takeProfit: 63500,
      currentPrice: 63000
    });
    const closeSpy = vi.fn();
    let vBal = 500;
    const deps = makeDeps(paperTrade, {
      executeRealCloseOnExchange: closeSpy,
      getVirtualBalance: () => vBal,
      setVirtualBalance: (v: number) => { vBal = v; }
    });

    await manageActiveTrades(deps);

    expect(closeSpy).not.toHaveBeenCalled();
    expect(paperTrade.status).toBe('CLOSED');
    expect(vBal).toBeGreaterThan(500);
  });

  it('23. P0-2b: Watchdog rejects CONFIRMED_FULL_CLOSE when remainingContracts is missing/null/string/NaN/Infinity or data backfill is used', async () => {
    const malformedPayloads = [
      {
        executionState: 'CONFIRMED_FULL_CLOSE', success: true, orderId: 'ord-missing-rem',
        closePrice: 63100, filledContracts: 2, needsReconciliation: false
      },
      {
        executionState: 'CONFIRMED_FULL_CLOSE', success: true, orderId: 'ord-null-rem',
        closePrice: 63100, filledContracts: 2, remainingContracts: null, needsReconciliation: false
      },
      {
        executionState: 'CONFIRMED_FULL_CLOSE', success: true, orderId: 'ord-str-rem',
        closePrice: 63100, filledContracts: 2, remainingContracts: '0', needsReconciliation: false
      },
      {
        executionState: 'CONFIRMED_FULL_CLOSE', success: true, orderId: 'ord-empty-str-rem',
        closePrice: 63100, filledContracts: 2, remainingContracts: '', needsReconciliation: false
      },
      {
        executionState: 'CONFIRMED_FULL_CLOSE', success: true, orderId: 'ord-nan-rem',
        closePrice: 63100, filledContracts: 2, remainingContracts: Number.NaN, needsReconciliation: false
      },
      {
        executionState: 'CONFIRMED_FULL_CLOSE', success: true, orderId: 'ord-inf-rem',
        closePrice: 63100, filledContracts: 2, remainingContracts: Number.POSITIVE_INFINITY, needsReconciliation: false
      },
      {
        executionState: 'CONFIRMED_FULL_CLOSE', success: true, remainingContracts: 0,
        needsReconciliation: false, data: { id: 'unverified-data-id', average: 63100, filled: 2 }
      }
    ];

    for (let i = 0; i < malformedPayloads.length; i++) {
      const trade = makeRealTrade({ id: `rt_p02b_full_${i}` });
      const deps = makeDeps(trade, {
        executeRealCloseOnExchange: vi.fn().mockResolvedValue(malformedPayloads[i])
      });
      await manageActiveTrades(deps);

      expect(trade.status).toBe('OPEN');
      expect((trade as any).closeState).toBe('OPEN_UNKNOWN');
      expect((trade as any).needsReconciliation).toBe(true);
      expect((trade as any).closeNeedsReconciliation).toBe(true);
      expect(trade.closeTime).toBeUndefined();
      expect(trade.closePrice).toBeUndefined();
      expect(trade.pnl).toBeUndefined();
      expect(trade.outcome).toBeUndefined();
      expect(trade.history.filter((h: any) => h.type === 'CLOSE')).toHaveLength(0);
    }
  });

  it('24. P0-2b: Watchdog rejects malformed CONFIRMED_PARTIAL_CLOSE without mutating amount/margin/tpStages/SL/history', async () => {
    const malformedPartials = [
      {
        executionState: 'CONFIRMED_PARTIAL_CLOSE', success: true, orderId: 'part-no-rem',
        closePrice: 63600, filledContracts: 1, needsReconciliation: false
      },
      {
        executionState: 'CONFIRMED_PARTIAL_CLOSE', success: true, orderId: 'part-zero-rem',
        closePrice: 63600, filledContracts: 1, remainingContracts: 0, needsReconciliation: false
      },
      {
        executionState: 'CONFIRMED_PARTIAL_CLOSE', success: true, remainingContracts: 3,
        needsReconciliation: false, data: { id: 'data-only-id', average: 63600, filled: 1 }
      }
    ];

    for (let i = 0; i < malformedPartials.length; i++) {
      const trade = makeRealTrade({
        id: `rt_p02b_part_${i}`,
        takeProfit: 50000,
        stopLoss: 65000,
        currentPrice: 63500,
        amount: 100,
        margin: 100,
        isProtected: true,
        protectionLevel: 2,
        tpStages: [{ closeRatio: 0.25, targetPercent: 2.0, targetPrice: 63700, executed: false }]
      });
      const deps = makeDeps(trade, {
        executeRealPartialCloseOnExchange: vi.fn().mockResolvedValue(malformedPartials[i])
      });

      await manageActiveTrades(deps);

      expect(trade.status).toBe('OPEN');
      expect((trade as any).closeState).toBe('OPEN_UNKNOWN');
      expect((trade as any).needsReconciliation).toBe(true);
      expect(trade.amount).toBe(100);
      expect(trade.margin).toBe(100);
      expect(trade.stopLoss).toBe(65000);
      expect(trade.tpStages[0].executed).toBe(false);
      expect(trade.history.filter((h: any) => h.type === 'CLOSE')).toHaveLength(0);
    }
  });
});

