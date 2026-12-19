import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import ccxt from 'ccxt';
import {
  executeLimitOrderWithTimeout,
  LimitOrderWithTimeoutParams,
  executeSingleAccountOpen,
  executeRealOpenOnExchange,
  executeRealCloseOnExchange,
  executeRealPartialCloseOnExchange,
  resetCcxtClientPool
} from './realTradeEngine.ts';

describe('executeLimitOrderWithTimeout', () => {
  const createMockDeps = () => ({
    isRealTradingAllowed: () => true,
    getGlobalSettings: () => ({}),
    formatFuturesSymbol: (s: string) => s,
    enrichExchangeError: (err: any) => err?.message || String(err)
  });

  it('handles immediate fill directly upon order creation', async () => {
    const mockClient = {
      createOrder: vi.fn().mockResolvedValue({
        id: 'ord-immediate',
        status: 'closed',
        average: 105.5,
        price: 105.5
      }),
      fetchOrder: vi.fn(),
      cancelOrder: vi.fn()
    };

    const params: LimitOrderWithTimeoutParams = {
      client: mockClient,
      formattedSymbol: 'BTC/USDT:USDT',
      orderSide: 'buy',
      contracts: 0.5,
      targetPrice: 105.5,
      deps: createMockDeps()
    };

    const outcome = await executeLimitOrderWithTimeout(params);

    expect(mockClient.createOrder).toHaveBeenCalledWith(
      'BTC/USDT:USDT',
      'limit',
      'buy',
      0.5,
      105.5,
      {}
    );
    expect(mockClient.fetchOrder).not.toHaveBeenCalled();
    expect(mockClient.cancelOrder).not.toHaveBeenCalled();
    expect(outcome).toEqual({
      status: 'filled',
      order: expect.objectContaining({ id: 'ord-immediate', status: 'closed' }),
      entryPrice: 105.5
    });
  });

  it('handles fill on the first polling check', async () => {
    const mockClient = {
      createOrder: vi.fn().mockResolvedValue({
        id: 'ord-first-poll',
        status: 'open'
      }),
      fetchOrder: vi.fn().mockResolvedValue({
        id: 'ord-first-poll',
        status: 'closed',
        average: 105.4
      }),
      cancelOrder: vi.fn()
    };

    const params: LimitOrderWithTimeoutParams = {
      client: mockClient,
      formattedSymbol: 'ETH/USDT:USDT',
      orderSide: 'sell',
      contracts: 2.0,
      targetPrice: 105.4,
      pollIntervalMs: 5,
      deps: createMockDeps()
    };

    const outcome = await executeLimitOrderWithTimeout(params);

    expect(mockClient.fetchOrder).toHaveBeenCalledWith('ord-first-poll', 'ETH/USDT:USDT');
    expect(outcome).toEqual({
      status: 'filled',
      order: expect.objectContaining({ id: 'ord-first-poll', status: 'closed' }),
      entryPrice: 105.4
    });
  });

  it('handles fill after multiple status polling attempts', async () => {
    const mockClient = {
      createOrder: vi.fn().mockResolvedValue({
        id: 'ord-multi-poll',
        status: 'open'
      }),
      fetchOrder: vi
        .fn()
        .mockResolvedValueOnce({ id: 'ord-multi-poll', status: 'open' })
        .mockResolvedValueOnce({ id: 'ord-multi-poll', status: 'open' })
        .mockResolvedValueOnce({ id: 'ord-multi-poll', status: 'closed', average: 105.62, filled: 10, price: 105.62 }),
      cancelOrder: vi.fn()
    };

    const params: LimitOrderWithTimeoutParams = {
      client: mockClient,
      formattedSymbol: 'SOL/USDT:USDT',
      orderSide: 'buy',
      contracts: 10,
      targetPrice: 105.6,
      pollIntervalMs: 5,
      deps: createMockDeps()
    };

    const outcome = await executeLimitOrderWithTimeout(params);

    expect(mockClient.fetchOrder).toHaveBeenCalledTimes(3);
    expect(mockClient.cancelOrder).not.toHaveBeenCalled();
    expect(outcome).toEqual({
      status: 'filled',
      order: expect.objectContaining({ id: 'ord-multi-poll', status: 'closed' }),
      entryPrice: 105.62
    });
  });

  it('times out when order remains open and cancels order on exchange', async () => {
    const mockClient = {
      createOrder: vi.fn().mockResolvedValue({
        id: 'ord-timeout',
        status: 'open'
      }),
      fetchOrder: vi.fn().mockResolvedValue({
        id: 'ord-timeout',
        status: 'open'
      }),
      cancelOrder: vi.fn().mockResolvedValue({ success: true })
    };

    const params: LimitOrderWithTimeoutParams = {
      client: mockClient,
      formattedSymbol: 'BTC/USDT:USDT',
      orderSide: 'buy',
      contracts: 1,
      targetPrice: 100,
      timeoutMs: 25,
      pollIntervalMs: 10,
      deps: createMockDeps()
    };

    const outcome = await executeLimitOrderWithTimeout(params);

    expect(outcome).toEqual({ status: 'timed_out' });
    expect(mockClient.cancelOrder).toHaveBeenCalledWith('ord-timeout', 'BTC/USDT:USDT');
  });

  it('returns timed_out gracefully even if cancelOrder fails', async () => {
    const mockClient = {
      createOrder: vi.fn().mockResolvedValue({
        id: 'ord-cancel-fail',
        status: 'open'
      }),
      fetchOrder: vi.fn().mockResolvedValue({
        id: 'ord-cancel-fail',
        status: 'open'
      }),
      cancelOrder: vi.fn().mockRejectedValue(new Error('Order already filled or not found'))
    };

    const params: LimitOrderWithTimeoutParams = {
      client: mockClient,
      formattedSymbol: 'BTC/USDT:USDT',
      orderSide: 'sell',
      contracts: 1,
      targetPrice: 100,
      timeoutMs: 25,
      pollIntervalMs: 10,
      deps: createMockDeps()
    };

    const outcome = await executeLimitOrderWithTimeout(params);

    expect(outcome).toEqual({ status: 'timed_out' });
    expect(mockClient.cancelOrder).toHaveBeenCalledWith('ord-cancel-fail', 'BTC/USDT:USDT');
  });

  it('returns error when order creation fails', async () => {
    const mockClient = {
      createOrder: vi.fn().mockRejectedValue(new Error('Stop retrying because account has insufficient funds -1054')),
      fetchOrder: vi.fn(),
      cancelOrder: vi.fn()
    };

    const params: LimitOrderWithTimeoutParams = {
      client: mockClient,
      formattedSymbol: 'ETH/USDT:USDT',
      orderSide: 'buy',
      contracts: 5,
      targetPrice: 2500,
      deps: createMockDeps()
    };

    const outcome = await executeLimitOrderWithTimeout(params);

    expect(outcome.status).toBe('error');
    if (outcome.status === 'error') {
      expect(outcome.error).toContain('insufficient funds');
    }
    expect(mockClient.fetchOrder).not.toHaveBeenCalled();
    expect(mockClient.cancelOrder).not.toHaveBeenCalled();
  });

  it('returns error when order is externally canceled or rejected', async () => {
    const mockClient = {
      createOrder: vi.fn().mockResolvedValue({
        id: 'ord-rejected',
        status: 'open'
      }),
      fetchOrder: vi.fn().mockResolvedValue({
        id: 'ord-rejected',
        status: 'rejected'
      }),
      cancelOrder: vi.fn()
    };

    const params: LimitOrderWithTimeoutParams = {
      client: mockClient,
      formattedSymbol: 'SOL/USDT:USDT',
      orderSide: 'buy',
      contracts: 1,
      targetPrice: 150,
      pollIntervalMs: 5,
      deps: createMockDeps()
    };

    const outcome = await executeLimitOrderWithTimeout(params);

    expect(outcome).toEqual({
      status: 'error',
      error: 'Order ord-rejected was rejected externally'
    });
  });

  it('returns error if order has no order id from exchange', async () => {
    const mockClient = {
      createOrder: vi.fn().mockResolvedValue({ status: 'open' }),
      fetchOrder: vi.fn(),
      cancelOrder: vi.fn()
    };

    const params: LimitOrderWithTimeoutParams = {
      client: mockClient,
      formattedSymbol: 'BTC/USDT:USDT',
      orderSide: 'buy',
      contracts: 1,
      targetPrice: 100,
      deps: createMockDeps()
    };

    const outcome = await executeLimitOrderWithTimeout(params);

    expect(outcome).toEqual({
      status: 'error',
      error: 'Order was created but no order id returned by exchange'
    });
  });
});

describe('executeSingleAccountOpen and executeRealOpenOnExchange with OTE', () => {
  const createMockDeps = () => ({
    isRealTradingAllowed: () => true,
    getGlobalSettings: () => ({
      exchangeApiConfig: {
        name: 'PrimaryAcc',
        exchange: 'weex',
        apiKey: 'key123',
        apiSecret: 'sec123',
        isEnabled: true
      }
    }),
    formatFuturesSymbol: (s: string) => s,
    enrichExchangeError: (err: any) => err?.message || String(err)
  });

  const mockClientInstance: any = {
    markets: {
      'BTC/USDT': { contractSize: 1, limits: { amount: { min: 0.001 } } },
      'BTC/USDT:USDT': { contractSize: 1, limits: { amount: { min: 0.001 } } }
    },
    market: vi.fn((s: string) => mockClientInstance.markets[s] || { contractSize: 1, limits: { amount: { min: 0.001 } } }),
    has: { setMarginMode: false, setLeverage: false },
    loadMarkets: vi.fn().mockResolvedValue({}),
    setMarginMode: vi.fn().mockResolvedValue({}),
    setLeverage: vi.fn().mockResolvedValue({}),
    fetchTicker: vi.fn().mockResolvedValue({ last: 100 }),
    amountToPrecision: vi.fn((_sym: string, amt: number) => String(amt)),
    createOrder: vi.fn(),
    fetchOrder: vi.fn(),
    fetchMyTrades: vi.fn(),
    cancelOrder: vi.fn()
  };

  const originalCcxtWeex = (ccxt as any).weex;

  beforeEach(() => {
    resetCcxtClientPool();
    vi.clearAllMocks();
    mockClientInstance.createOrder.mockReset();
    mockClientInstance.fetchOrder.mockReset();
    mockClientInstance.fetchMyTrades.mockReset();
    mockClientInstance.cancelOrder.mockReset();
    delete process.env.OFFLINE_MODE;
    delete process.env.TEST_MODE;

    (ccxt as any).weex = class {
      constructor() {
        return mockClientInstance;
      }
    };
  });

  afterAll(() => {
    (ccxt as any).weex = originalCcxtWeex;
  });

  const accountConfig = {
    name: 'PrimaryAcc',
    exchange: 'weex',
    apiKey: 'key123',
    apiSecret: 'sec123',
    isEnabled: true
  };

  it('executes limit order when oteOptions is provided and succeeds on fill', async () => {
    mockClientInstance.createOrder.mockResolvedValue({
      id: 'ord-ote-fill',
      status: 'closed',
      average: 98.2,
      price: 98.2
    });

    const res = await executeSingleAccountOpen(
      accountConfig,
      'BTC/USDT',
      'LONG',
      100,
      10,
      undefined,
      undefined,
      createMockDeps(),
      { targetPrice: 98.2, timeoutMs: 1000 }
    );

    expect(mockClientInstance.createOrder).toHaveBeenCalledWith(
      'BTC/USDT',
      'limit',
      'buy',
      expect.any(Number),
      98.2,
      expect.any(Object)
    );
    expect(res.success).toBe(true);
    expect(res.entryPrice).toBe(98.2);
    expect(res.data.id).toBe('ord-ote-fill');
  });

  it('returns OTE_TIMEOUT error when limit order times out', async () => {
    mockClientInstance.createOrder.mockResolvedValue({
      id: 'ord-ote-timeout',
      status: 'open'
    });
    mockClientInstance.fetchOrder.mockResolvedValue({
      id: 'ord-ote-timeout',
      status: 'open'
    });
    mockClientInstance.cancelOrder.mockResolvedValue({});

    const res = await executeSingleAccountOpen(
      accountConfig,
      'BTC/USDT',
      'LONG',
      100,
      10,
      undefined,
      undefined,
      createMockDeps(),
      { targetPrice: 98.2, timeoutMs: 20, pollIntervalMs: 5 }
    );

    expect(res.success).toBe(false);
    expect(res.error).toBe('OTE_TIMEOUT: price did not retrace into target zone within timeout window');
  });

  it('returns error when limit order creation fails', async () => {
    mockClientInstance.createOrder.mockRejectedValue(new Error('Insufficient margin for order'));

    const res = await executeSingleAccountOpen(
      accountConfig,
      'BTC/USDT',
      'LONG',
      100,
      10,
      undefined,
      undefined,
      createMockDeps(),
      { targetPrice: 98.2 }
    );

    expect(res.success).toBe(false);
    expect(res.error).toContain('Insufficient margin');
  });

  it('falls back to existing market order path when oteOptions is not provided', async () => {
    mockClientInstance.createOrder.mockResolvedValue({
      id: 'ord-market-normal',
      status: 'closed',
      average: 100,
      price: 100
    });

    const res = await executeSingleAccountOpen(
      accountConfig,
      'BTC/USDT',
      'LONG',
      100,
      10,
      undefined,
      undefined,
      createMockDeps()
    );

    expect(mockClientInstance.createOrder).toHaveBeenCalledWith(
      'BTC/USDT',
      'market',
      'buy',
      expect.any(Number),
      undefined,
      expect.any(Object)
    );
    expect(res.success).toBe(true);
    expect(res.entryPrice).toBe(100);
  });

  it('collects sanitized entry notional/fees after confirmation without any additional order mutation', async () => {
    mockClientInstance.createOrder.mockResolvedValue({
      id: 'ord-entry-evidence',
      status: 'closed',
      average: 101,
      filled: 2,
      cost: 202
    });
    mockClientInstance.fetchMyTrades.mockResolvedValueOnce([{
      orderId: 'ord-entry-evidence',
      symbol: 'BTC/USDT',
      side: 'buy',
      positionSide: 'LONG',
      amount: 2,
      price: 101,
      cost: 202,
      timestamp: 1_700_000_000_000,
      fee: { currency: 'USDT', cost: 0.0202 },
      info: { apiSecret: 'must-not-leak' }
    }]);

    const res = await executeSingleAccountOpen(
      accountConfig,
      'BTC/USDT',
      'LONG',
      100,
      10,
      undefined,
      undefined,
      createMockDeps()
    );

    expect(res.success).toBe(true);
    expect(res.entryExecution).toMatchObject({
      orderId: 'ord-entry-evidence',
      filledContracts: 2,
      notionalUsd: 202,
      notionalStatus: 'CONFIRMED',
      feeUsd: 0.0202,
      feeStatus: 'CONFIRMED'
    });
    expect(JSON.stringify(res.entryExecution)).not.toContain('must-not-leak');
    expect(mockClientInstance.fetchMyTrades).toHaveBeenCalledWith('BTC/USDT', undefined, 200);
    expect(mockClientInstance.createOrder).toHaveBeenCalledTimes(1);
    expect(mockClientInstance.cancelOrder).not.toHaveBeenCalled();
  });

  it('executeRealOpenOnExchange forwards oteOptions to executeSingleAccountOpen', async () => {
    mockClientInstance.createOrder.mockResolvedValue({
      id: 'ord-real-open-ote',
      status: 'closed',
      average: 99.0,
      price: 99.0
    });

    const res = await executeRealOpenOnExchange(
      'BTC/USDT',
      'LONG',
      100,
      10,
      undefined,
      undefined,
      createMockDeps(),
      { targetPrice: 99.0, timeoutMs: 500 }
    );

    expect(mockClientInstance.createOrder).toHaveBeenCalledWith(
      'BTC/USDT',
      'limit',
      'buy',
      expect.any(Number),
      99.0,
      expect.any(Object)
    );
    expect(res.success).toBe(true);
    expect(res.entryPrice).toBe(99.0);
  });

  it('executeRealOpenOnExchange accepts oteOptions as 5th argument when SL/TP omitted', async () => {
    mockClientInstance.createOrder.mockResolvedValue({
      id: 'ord-real-open-ote-5th',
      status: 'closed',
      average: 97.5,
      price: 97.5
    });

    const res = await executeRealOpenOnExchange(
      'BTC/USDT',
      'LONG',
      100,
      10,
      { targetPrice: 97.5, timeoutMs: 500 },
      undefined,
      createMockDeps()
    );

    expect(mockClientInstance.createOrder).toHaveBeenCalledWith(
      'BTC/USDT',
      'limit',
      'buy',
      expect.any(Number),
      97.5,
      expect.any(Object)
    );
    expect(res.success).toBe(true);
    expect(res.entryPrice).toBe(97.5);
  });

  describe('P0-1 Fail-closed confirmation, orderId propagation & multi-account invariants', () => {
    it('1. WEEX code=200/msg=success exception without order payload -> OPEN_UNKNOWN/needsReconciliation, createOrder called once', async () => {
      mockClientInstance.createOrder.mockRejectedValue(new Error('weex {"code":"200","msg":"success"}'));

      const res = await executeSingleAccountOpen(
        accountConfig,
        'BTC/USDT',
        'LONG',
        100,
        10,
        undefined,
        undefined,
        createMockDeps()
      );

      expect(mockClientInstance.createOrder).toHaveBeenCalledTimes(1);
      expect(res.success).toBe(false);
      expect(res.needsReconciliation).toBe(true);
      expect(res.reason).toBe('ORDER_OUTCOME_UNKNOWN');
      expect(res.orderId).toBeUndefined();
    });

    it('2. createOrder returns object without order.id -> not OPEN, not CANCELLED, needsReconciliation=true, createOrder called once', async () => {
      mockClientInstance.createOrder.mockResolvedValue({
        status: 'closed',
        average: 101.2
      });

      const res = await executeSingleAccountOpen(
        accountConfig,
        'BTC/USDT',
        'LONG',
        100,
        10,
        undefined,
        undefined,
        createMockDeps()
      );

      expect(mockClientInstance.createOrder).toHaveBeenCalledTimes(1);
      expect(res.success).toBe(false);
      expect(res.needsReconciliation).toBe(true);
      expect(res.reason).toBe('ORDER_OUTCOME_UNKNOWN');
      expect(res.orderId).toBeUndefined();
    });

    it('3. Timeout/network failure during createOrder -> needsReconciliation=true, createOrder called once (no blind retry)', async () => {
      mockClientInstance.createOrder.mockRejectedValue(new Error('ETIMEDOUT: socket hang up during order create'));

      const res = await executeSingleAccountOpen(
        accountConfig,
        'BTC/USDT',
        'SHORT',
        100,
        10,
        undefined,
        undefined,
        createMockDeps()
      );

      expect(mockClientInstance.createOrder).toHaveBeenCalledTimes(1);
      expect(res.success).toBe(false);
      expect(res.needsReconciliation).toBe(true);
      expect(res.reason).toBe('ORDER_OUTCOME_UNKNOWN');
    });

    it('4. Order with valid id and confirmed execution -> success=true, orderId returned, entryPrice from cost/filled (not ticker price)', async () => {
      mockClientInstance.fetchTicker.mockResolvedValue({ last: 100 });
      mockClientInstance.createOrder.mockResolvedValue({
        id: 'ord-mkt-cost-filled',
        status: 'closed',
        filled: 10,
        cost: 1035
      });

      const res = await executeSingleAccountOpen(
        accountConfig,
        'BTC/USDT',
        'LONG',
        100,
        10,
        undefined,
        undefined,
        createMockDeps()
      );

      expect(mockClientInstance.createOrder).toHaveBeenCalledTimes(1);
      expect(mockClientInstance.fetchOrder).not.toHaveBeenCalled();
      expect(res.success).toBe(true);
      expect(res.orderId).toBe('ord-mkt-cost-filled');
      expect(res.entryPrice).toBeCloseTo(103.5, 6);
      expect(res.needsReconciliation).toBe(false);
    });

    it('5 & 6. createOrder returns id with open/unconfirmed fill -> bounded fetchOrder confirms closed -> OPEN with orderId & actual fill price', async () => {
      mockClientInstance.fetchTicker.mockResolvedValue({ last: 100 });
      mockClientInstance.createOrder.mockResolvedValue({
        id: 'ord-needs-fetch-1',
        status: 'open',
        price: 100
      });
      mockClientInstance.fetchOrder.mockResolvedValue({
        id: 'ord-needs-fetch-1',
        status: 'closed',
        average: 102.75
      });

      const res = await executeSingleAccountOpen(
        accountConfig,
        'BTC/USDT',
        'LONG',
        100,
        10,
        undefined,
        undefined,
        createMockDeps()
      );

      expect(mockClientInstance.createOrder).toHaveBeenCalledTimes(1);
      expect(mockClientInstance.fetchOrder).toHaveBeenCalledWith('ord-needs-fetch-1', 'BTC/USDT');
      expect(res.success).toBe(true);
      expect(res.orderId).toBe('ord-needs-fetch-1');
      expect(res.entryPrice).toBe(102.75);
      expect(res.needsReconciliation).toBe(false);
    });

    it('7. fetchOrder fails or remains open/no fill price -> OPEN_UNKNOWN, orderId preserved, needsReconciliation=true', async () => {
      mockClientInstance.createOrder.mockResolvedValue({
        id: 'ord-fetch-fail-99',
        status: 'open'
      });
      mockClientInstance.fetchOrder.mockRejectedValue(new Error('ETIMEDOUT fetching order'));

      const res = await executeSingleAccountOpen(
        accountConfig,
        'BTC/USDT',
        'LONG',
        100,
        10,
        undefined,
        undefined,
        createMockDeps()
      );

      expect(mockClientInstance.createOrder).toHaveBeenCalledTimes(1);
      expect(mockClientInstance.fetchOrder).toHaveBeenCalledTimes(1);
      expect(res.success).toBe(false);
      expect(res.orderId).toBe('ord-fetch-fail-99');
      expect(res.needsReconciliation).toBe(true);
      expect(res.reason).toBe('ORDER_OUTCOME_UNKNOWN');
    });

    it('8. Definite rejected/cancelled/expired with filled=0 -> proven non-fill without needsReconciliation', async () => {
      mockClientInstance.createOrder.mockResolvedValue({
        id: 'ord-cancelled-zero',
        status: 'canceled',
        filled: 0
      });

      const res = await executeSingleAccountOpen(
        accountConfig,
        'BTC/USDT',
        'LONG',
        100,
        10,
        undefined,
        undefined,
        createMockDeps()
      );

      expect(res.success).toBe(false);
      expect(res.needsReconciliation).toBe(false);
      expect(res.reason).not.toBe('ORDER_OUTCOME_UNKNOWN');
      expect(res.orderId).toBe('ord-cancelled-zero');
    });

    it('9. Partial fill with subsequent cancel -> NOT safe CANCELLED, requires reconciliation with orderId saved', async () => {
      mockClientInstance.createOrder.mockResolvedValue({
        id: 'ord-partial-cancel',
        status: 'canceled',
        filled: 0.4,
        average: 100.5
      });

      const res = await executeSingleAccountOpen(
        accountConfig,
        'BTC/USDT',
        'LONG',
        100,
        10,
        undefined,
        undefined,
        createMockDeps()
      );

      expect(res.success).toBe(false);
      expect(res.needsReconciliation).toBe(true);
      expect(res.reason).toBe('ORDER_OUTCOME_UNKNOWN');
      expect(res.orderId).toBe('ord-partial-cancel');
    });

    it('10. Multi-account: propagates primary orderId and blocks overall OPEN when any account is unknown', async () => {
      const multiDeps = {
        isRealTradingAllowed: () => true,
        getGlobalSettings: () => ({
          exchangeApiConfig: {
            name: 'PrimaryAcc',
            exchange: 'weex',
            apiKey: 'key_primary',
            apiSecret: 'sec_primary',
            isEnabled: true,
            multiAccounts: [
              {
                id: 'copy_1',
                name: 'CopyAcc1',
                exchange: 'weex',
                apiKey: 'key_copy_1',
                apiSecret: 'sec_copy_1',
                isEnabled: true
              }
            ]
          }
        }),
        formatFuturesSymbol: (s: string) => s,
        enrichExchangeError: (err: any) => err?.message || String(err)
      };

      // Case A: Both confirmed -> overall OPEN with primary orderId and both accountOutcomes
      mockClientInstance.createOrder
        .mockResolvedValueOnce({ id: 'ord-acc-1', status: 'closed', average: 101 })
        .mockResolvedValueOnce({ id: 'ord-acc-2', status: 'closed', average: 101.2 });

      const bothOk = await executeRealOpenOnExchange('BTC/USDT', 'LONG', 100, 10, undefined, undefined, multiDeps);
      expect(bothOk.success).toBe(true);
      expect(bothOk.orderId).toBe('ord-acc-1');
      expect(bothOk.multiAccountExecutedCount).toBe(2);
      expect(bothOk.totalConfiguredAccounts).toBe(2);
      expect(bothOk.accountOutcomes?.map((a) => a.orderId)).toEqual(['ord-acc-1', 'ord-acc-2']);

      // Case B: Mixed confirmed (acc1) + unknown (acc2 timeout) -> NOT overall OPEN, needsReconciliation=true, preserves IDs
      vi.clearAllMocks();
      resetCcxtClientPool();
      mockClientInstance.market.mockImplementation((s: string) => mockClientInstance.markets[s] || { contractSize: 1, limits: { amount: { min: 0.001 } } });
      mockClientInstance.loadMarkets.mockResolvedValue({});
      mockClientInstance.fetchTicker.mockResolvedValue({ last: 100 });
      mockClientInstance.amountToPrecision.mockImplementation((_sym: string, amt: number) => String(amt));
      mockClientInstance.createOrder
        .mockResolvedValueOnce({ id: 'ord-acc-1-ok', status: 'closed', average: 101 })
        .mockRejectedValueOnce(new Error('ETIMEDOUT on copy account'));

      const mixed = await executeRealOpenOnExchange('BTC/USDT', 'LONG', 100, 10, undefined, undefined, multiDeps);
      expect(mixed.success).toBe(false);
      expect(mixed.needsReconciliation).toBe(true);
      expect(mixed.reason).toBe('ORDER_OUTCOME_UNKNOWN');
      expect(mixed.orderId).toBe('ord-acc-1-ok');
      expect(mixed.multiAccountExecutedCount).toBe(1);
      expect(mixed.totalConfiguredAccounts).toBe(2);
      expect(mixed.accountOutcomes?.find((a) => a.orderId === 'ord-acc-1-ok')?.success).toBe(true);
      expect(mixed.accountOutcomes?.some((a) => a.needsReconciliation === true)).toBe(true);
    });

    it('10b. Multi-account evidence stays account-scoped and is never promoted to a shared top-level execution', async () => {
      const multiDeps = {
        isRealTradingAllowed: () => true,
        getGlobalSettings: () => ({
          exchangeApiConfig: {
            name: 'PrimaryAcc', exchange: 'weex', apiKey: 'key_primary', apiSecret: 'sec_primary', isEnabled: true,
            multiAccounts: [{ id: 'copy_1', name: 'CopyAcc1', exchange: 'weex', apiKey: 'key_copy_1', apiSecret: 'sec_copy_1', isEnabled: true }]
          }
        }),
        formatFuturesSymbol: (s: string) => s,
        enrichExchangeError: (err: any) => err?.message || String(err)
      };
      mockClientInstance.createOrder
        .mockResolvedValueOnce({ id: 'ord-evidence-acc-1', status: 'closed', average: 100, filled: 2 })
        .mockResolvedValueOnce({ id: 'ord-evidence-acc-2', status: 'closed', average: 100, filled: 2 });
      const fills = ['ord-evidence-acc-1', 'ord-evidence-acc-2'].map(orderId => ({
        orderId, symbol: 'BTC/USDT', side: 'buy', amount: 2, price: 100, cost: 200,
        timestamp: 1_700_000_000_000, fee: { currency: 'USDT', cost: 0.02 }
      }));
      mockClientInstance.fetchMyTrades
        .mockResolvedValueOnce(fills)
        .mockResolvedValueOnce(fills);

      const res = await executeRealOpenOnExchange('BTC/USDT', 'LONG', 100, 10, undefined, undefined, multiDeps);

      expect(res.success).toBe(true);
      expect(res.entryExecution).toBeUndefined();
      expect(res.accountOutcomes).toHaveLength(2);
      for (const outcome of res.accountOutcomes || []) {
        expect(outcome.entryExecution?.orderId).toBe(outcome.orderId);
        expect(outcome.entryExecution?.notionalUsd).toBe(200);
        expect(outcome.entryExecution?.feeUsd).toBe(0.02);
      }
    });

    it('16a. OTE: detects fill right before/during cancel via final fetchOrder and returns OPEN with orderId', async () => {
      mockClientInstance.createOrder.mockResolvedValue({
        id: 'ord-ote-late-fill',
        status: 'open'
      });
      // Poll check sees open; post-cancel final fetchOrder sees closed/filled!
      mockClientInstance.fetchOrder
        .mockResolvedValueOnce({ id: 'ord-ote-late-fill', status: 'open' })
        .mockResolvedValueOnce({ id: 'ord-ote-late-fill', status: 'closed', average: 98.1 });
      mockClientInstance.cancelOrder.mockRejectedValue(new Error('Order already filled'));

      const res = await executeSingleAccountOpen(
        accountConfig,
        'BTC/USDT',
        'LONG',
        100,
        10,
        undefined,
        undefined,
        createMockDeps(),
        { targetPrice: 98.2, timeoutMs: 100, pollIntervalMs: 5 }
      );

      expect(res.success).toBe(true);
      expect(res.orderId).toBe('ord-ote-late-fill');
      expect(res.entryPrice).toBe(98.1);
      expect(res.needsReconciliation).toBe(false);
    });

    it('16b. OTE: when cancelOrder fails and fill cannot be excluded, returns needsReconciliation=true instead of safe CANCELLED', async () => {
      mockClientInstance.createOrder.mockResolvedValue({
        id: 'ord-ote-ambig',
        status: 'open'
      });
      mockClientInstance.fetchOrder.mockResolvedValue({
        id: 'ord-ote-ambig',
        status: 'open'
      });
      mockClientInstance.cancelOrder.mockRejectedValue(new Error('Order already filled or not found'));

      const res = await executeSingleAccountOpen(
        accountConfig,
        'BTC/USDT',
        'LONG',
        100,
        10,
        undefined,
        undefined,
        createMockDeps(),
        { targetPrice: 98.2, timeoutMs: 100, pollIntervalMs: 5 }
      );

      expect(res.success).toBe(false);
      expect(res.needsReconciliation).toBe(true);
      expect(res.reason).toBe('ORDER_OUTCOME_UNKNOWN');
      expect(res.orderId).toBe('ord-ote-ambig');
    });

    it('P0-1b OTE: accepts average and cost/filled, rejects order.price fallback without average/cost and checks bounded fetchOrder once', async () => {
      // Case A: cost/filled accepted
      mockClientInstance.createOrder.mockResolvedValueOnce({
        id: 'ord-ote-cost-filled',
        status: 'closed',
        filled: 2,
        cost: 204,
        price: 100
      });

      const costRes = await executeSingleAccountOpen(
        accountConfig,
        'BTC/USDT',
        'LONG',
        100,
        10,
        undefined,
        undefined,
        createMockDeps(),
        { targetPrice: 100, timeoutMs: 1000, pollIntervalMs: 5 }
      );

      expect(mockClientInstance.createOrder).toHaveBeenCalledTimes(1);
      expect(costRes.success).toBe(true);
      expect(costRes.orderId).toBe('ord-ote-cost-filled');
      expect(costRes.entryPrice).toBeCloseTo(102, 6);

      // Case B: closed with price=100, filled=2, NO average/cost -> bounded fetchOrder recovers actual price
      vi.clearAllMocks();
      resetCcxtClientPool();
      mockClientInstance.market.mockImplementation((s: string) => mockClientInstance.markets[s] || { contractSize: 1, limits: { amount: { min: 0.001 } } });
      mockClientInstance.loadMarkets.mockResolvedValue({});
      mockClientInstance.fetchTicker.mockResolvedValue({ last: 100 });
      mockClientInstance.amountToPrecision.mockImplementation((_sym: string, amt: number) => String(amt));
      mockClientInstance.createOrder.mockResolvedValueOnce({
        id: 'ord-ote-closed-no-price',
        status: 'closed',
        price: 100,
        filled: 2
      });
      mockClientInstance.fetchOrder.mockResolvedValueOnce({
        id: 'ord-ote-closed-no-price',
        status: 'closed',
        price: 100,
        filled: 2,
        average: 99.25
      });

      const recoveredRes = await executeSingleAccountOpen(
        accountConfig,
        'BTC/USDT',
        'LONG',
        100,
        10,
        undefined,
        undefined,
        createMockDeps(),
        { targetPrice: 100, timeoutMs: 1000, pollIntervalMs: 5 }
      );

      expect(mockClientInstance.createOrder).toHaveBeenCalledTimes(1);
      expect(mockClientInstance.fetchOrder).toHaveBeenCalledTimes(1);
      expect(mockClientInstance.cancelOrder).not.toHaveBeenCalled();
      expect(recoveredRes.success).toBe(true);
      expect(recoveredRes.orderId).toBe('ord-ote-closed-no-price');
      expect(recoveredRes.entryPrice).toBe(99.25);

      // Case C: closed with price=100, filled=2, NO average/cost even after bounded fetchOrder -> OPEN_UNKNOWN with orderId preserved (NOT OPEN at 100)
      vi.clearAllMocks();
      resetCcxtClientPool();
      mockClientInstance.market.mockImplementation((s: string) => mockClientInstance.markets[s] || { contractSize: 1, limits: { amount: { min: 0.001 } } });
      mockClientInstance.loadMarkets.mockResolvedValue({});
      mockClientInstance.fetchTicker.mockResolvedValue({ last: 100 });
      mockClientInstance.amountToPrecision.mockImplementation((_sym: string, amt: number) => String(amt));
      mockClientInstance.createOrder.mockResolvedValueOnce({
        id: 'ord-ote-still-no-fill-price',
        status: 'closed',
        price: 100,
        filled: 2
      });
      mockClientInstance.fetchOrder.mockResolvedValue({
        id: 'ord-ote-still-no-fill-price',
        status: 'closed',
        price: 100,
        filled: 2
      });

      const unknownRes = await executeSingleAccountOpen(
        accountConfig,
        'BTC/USDT',
        'LONG',
        100,
        10,
        undefined,
        undefined,
        createMockDeps(),
        { targetPrice: 100, timeoutMs: 1000, pollIntervalMs: 5 }
      );

      expect(mockClientInstance.createOrder).toHaveBeenCalledTimes(1);
      expect(mockClientInstance.fetchOrder).toHaveBeenCalled();
      expect(mockClientInstance.cancelOrder).not.toHaveBeenCalled();
      expect(unknownRes.success).toBe(false);
      expect(unknownRes.entryPrice).toBeUndefined();
      expect(unknownRes.orderId).toBe('ord-ote-still-no-fill-price');
      expect(unknownRes.needsReconciliation).toBe(true);
      expect(unknownRes.reason).toBe('ORDER_OUTCOME_UNKNOWN');
    });

    it('P0-1b Pre-order failures before createOrder explicitly set needsReconciliation=false and machine-readable reason', async () => {
      const noClientRes = await executeSingleAccountOpen(
        { ...accountConfig, apiKey: '' },
        'BTC/USDT',
        'LONG',
        100,
        10,
        undefined,
        undefined,
        createMockDeps()
      );
      expect(noClientRes.success).toBe(false);
      expect(noClientRes.needsReconciliation).toBe(false);
      expect(noClientRes.reason).toBeTruthy();

      mockClientInstance.fetchTicker.mockResolvedValueOnce({ last: 0 });
      const badPriceRes = await executeSingleAccountOpen(
        accountConfig,
        'BTC/USDT',
        'LONG',
        100,
        10,
        undefined,
        undefined,
        createMockDeps()
      );
      expect(badPriceRes.success).toBe(false);
      expect(badPriceRes.needsReconciliation).toBe(false);
      expect(badPriceRes.reason).toBeTruthy();
      expect(mockClientInstance.createOrder).not.toHaveBeenCalled();

      const disabledRes = await executeRealOpenOnExchange(
        'BTC/USDT',
        'LONG',
        100,
        10,
        undefined,
        undefined,
        { ...createMockDeps(), isRealTradingAllowed: () => false }
      );
      expect(disabledRes.success).toBe(false);
      expect(disabledRes.needsReconciliation).toBe(false);
      expect(disabledRes.reason).toBeTruthy();
    });
  });
});

describe('P0-2 Fail-closed real full & partial close lifecycle', () => {
  const baseMarket = {
    symbol: 'BTC/USDT:USDT',
    contractSize: 1,
    precision: { amount: 0.001 },
    limits: { amount: { min: 0.001 } }
  };

  let mockCloseClient: any;
  let globalSettingsRef: any;
  const originalCcxtWeex = (ccxt as any).weex;

  const createCloseDeps = () => ({
    isRealTradingAllowed: () => true,
    getGlobalSettings: () => globalSettingsRef,
    formatFuturesSymbol: (s: string) => (s.includes(':') ? s : `${s}:USDT`),
    enrichExchangeError: (err: any) => err?.message || String(err)
  });

  beforeEach(() => {
    resetCcxtClientPool();
    vi.clearAllMocks();
    delete process.env.OFFLINE_MODE;
    delete process.env.TEST_MODE;

    globalSettingsRef = {
      exchangeApiConfig: {
        name: 'PrimaryCloseAcc',
        exchange: 'weex',
        apiKey: 'close_key_1',
        apiSecret: 'close_sec_1',
        isEnabled: true
      }
    };

    mockCloseClient = {
      id: 'weex',
      markets: {
        'BTC/USDT:USDT': baseMarket,
        'BTC/USDT': baseMarket
      },
      market: vi.fn((s: string) => mockCloseClient.markets[s] || baseMarket),
      has: {
        cancelAllOrders: true,
        fetchOpenOrders: true,
        setMarginMode: false,
        setLeverage: false
      },
      loadMarkets: vi.fn().mockResolvedValue({}),
      fetchPositions: vi.fn(),
      fetchOpenOrders: vi.fn().mockResolvedValue([]),
      cancelAllOrders: vi.fn().mockResolvedValue({}),
      cancelOrder: vi.fn().mockResolvedValue({}),
      createOrder: vi.fn(),
      fetchOrder: vi.fn(),
      fetchMyTrades: vi.fn(),
      amountToPrecision: vi.fn((_sym: string, amt: number) => String(Number(amt.toFixed(4))))
    };

    (ccxt as any).weex = class {
      constructor() {
        return mockCloseClient;
      }
    };
  });

  afterAll(() => {
    (ccxt as any).weex = originalCcxtWeex;
    resetCcxtClientPool();
  });

  it('1. Confirmed full close with average and zero remaining position', async () => {
    mockCloseClient.fetchPositions
      .mockResolvedValueOnce([{ symbol: 'BTC/USDT:USDT', side: 'long', contracts: 2 }])
      .mockResolvedValueOnce([]);
    mockCloseClient.createOrder.mockResolvedValueOnce({
      id: 'close-ord-1',
      status: 'closed',
      average: 64123.5,
      filled: 2,
      price: 64000
    });
    mockCloseClient.fetchMyTrades.mockResolvedValueOnce([{
      orderId: 'close-ord-1', symbol: 'BTC/USDT:USDT', side: 'sell', positionSide: 'LONG',
      amount: 2, price: 64123.5, cost: 128247, timestamp: 1_700_000_000_000,
      fees: [{ currency: 'USDT', cost: 0.05 }]
    }]);

    const res: any = await executeRealCloseOnExchange('BTC/USDT', 'LONG', createCloseDeps());

    expect(mockCloseClient.createOrder).toHaveBeenCalledTimes(1);
    expect(mockCloseClient.createOrder).toHaveBeenCalledWith(
      'BTC/USDT:USDT',
      'market',
      'sell',
      2,
      undefined,
      expect.objectContaining({ reduceOnly: true })
    );
    expect(res.executionState).toBe('CONFIRMED_FULL_CLOSE');
    expect(res.success).toBe(true);
    expect(res.orderId).toBe('close-ord-1');
    expect(res.closePrice).toBe(64123.5);
    expect(res.filledContracts).toBe(2);
    expect(res.remainingContracts).toBe(0);
    expect(res.needsReconciliation).toBe(false);
    expect(res.closeExecution).toMatchObject({
      orderId: 'close-ord-1', notionalUsd: 128247, notionalStatus: 'CONFIRMED',
      feeUsd: 0.05, feeStatus: 'CONFIRMED'
    });
    expect(mockCloseClient.fetchMyTrades).toHaveBeenCalledWith('BTC/USDT:USDT', undefined, 200);
  });

  it('2. Confirms close price via cost/filled when average is absent', async () => {
    mockCloseClient.fetchPositions
      .mockResolvedValueOnce([{ symbol: 'BTC/USDT:USDT', side: 'short', contracts: 4 }])
      .mockResolvedValueOnce([{ symbol: 'BTC/USDT:USDT', side: 'short', contracts: 0 }]);
    mockCloseClient.createOrder.mockResolvedValueOnce({
      id: 'close-ord-cost-2',
      status: 'closed',
      filled: 4,
      cost: 256400
    });

    const res: any = await executeRealCloseOnExchange('BTC/USDT', 'SHORT', createCloseDeps());

    expect(res.executionState).toBe('CONFIRMED_FULL_CLOSE');
    expect(res.success).toBe(true);
    expect(res.orderId).toBe('close-ord-cost-2');
    expect(res.closePrice).toBeCloseTo(64100, 6);
    expect(res.filledContracts).toBe(4);
    expect(res.remainingContracts).toBe(0);
    expect(res.needsReconciliation).toBe(false);
  });

  it('3. Rejects order.price without average or cost/filled -> UNKNOWN and needsReconciliation=true', async () => {
    mockCloseClient.fetchPositions.mockResolvedValue([{ symbol: 'BTC/USDT:USDT', side: 'long', contracts: 2 }]);
    mockCloseClient.createOrder.mockResolvedValueOnce({
      id: 'close-ord-price-only',
      status: 'closed',
      price: 64500,
      filled: 2
    });
    mockCloseClient.fetchOrder.mockResolvedValue({
      id: 'close-ord-price-only',
      status: 'closed',
      price: 64500,
      filled: 2
    });

    const res: any = await executeRealCloseOnExchange('BTC/USDT', 'LONG', createCloseDeps());

    expect(mockCloseClient.createOrder).toHaveBeenCalledTimes(1);
    expect(res.success).toBe(false);
    expect(res.executionState).toBe('UNKNOWN');
    expect(res.needsReconciliation).toBe(true);
    expect(res.closePrice).toBeUndefined();
    expect(res.orderId).toBe('close-ord-price-only');
  });

  it('4. Order response lacking orderId/fill/price -> UNKNOWN and needsReconciliation=true', async () => {
    mockCloseClient.fetchPositions.mockResolvedValue([{ symbol: 'BTC/USDT:USDT', side: 'long', contracts: 2 }]);
    mockCloseClient.createOrder.mockResolvedValueOnce({
      status: 'closed',
      filled: 2,
      average: 64000
    });

    const res1: any = await executeRealCloseOnExchange('BTC/USDT', 'LONG', createCloseDeps());
    expect(res1.success).toBe(false);
    expect(res1.executionState).toBe('UNKNOWN');
    expect(res1.needsReconciliation).toBe(true);

    // Also when orderId exists & average exists, but filled is missing/zero
    mockCloseClient.fetchPositions.mockResolvedValue([{ symbol: 'BTC/USDT:USDT', side: 'long', contracts: 2 }]);
    mockCloseClient.createOrder.mockResolvedValueOnce({
      id: 'close-no-filled',
      status: 'closed',
      average: 64000
    });
    mockCloseClient.fetchOrder.mockResolvedValue({
      id: 'close-no-filled',
      status: 'closed',
      average: 64000
    });

    const res2: any = await executeRealCloseOnExchange('BTC/USDT', 'LONG', createCloseDeps());
    expect(res2.success).toBe(false);
    expect(res2.executionState).toBe('UNKNOWN');
    expect(res2.needsReconciliation).toBe(true);
  });

  it('5. Timeout after createOrder dispatch -> UNKNOWN and createOrder called strictly once', async () => {
    mockCloseClient.fetchPositions.mockResolvedValue([{ symbol: 'BTC/USDT:USDT', side: 'long', contracts: 2 }]);
    mockCloseClient.createOrder.mockRejectedValueOnce(new Error('ETIMEDOUT: socket hang up'));

    const res: any = await executeRealCloseOnExchange('BTC/USDT', 'LONG', createCloseDeps());

    expect(mockCloseClient.createOrder).toHaveBeenCalledTimes(1);
    expect(res.success).toBe(false);
    expect(res.executionState).toBe('UNKNOWN');
    expect(res.needsReconciliation).toBe(true);
  });

  it('6. Synthetic WEEX 200/success error without order payload -> UNKNOWN and createOrder called once', async () => {
    mockCloseClient.fetchPositions.mockResolvedValue([{ symbol: 'BTC/USDT:USDT', side: 'long', contracts: 2 }]);
    mockCloseClient.createOrder.mockRejectedValueOnce(new Error('weex {"code":"200","msg":"success"}'));

    const res: any = await executeRealCloseOnExchange('BTC/USDT', 'LONG', createCloseDeps());

    expect(mockCloseClient.createOrder).toHaveBeenCalledTimes(1);
    expect(res.success).toBe(false);
    expect(res.executionState).toBe('UNKNOWN');
    expect(res.needsReconciliation).toBe(true);
  });

  it('7. -1054 / FAILED_PRECONDITION does NOT cause a second createOrder', async () => {
    mockCloseClient.fetchPositions.mockResolvedValue([{ symbol: 'BTC/USDT:USDT', side: 'long', contracts: 2 }]);
    mockCloseClient.createOrder.mockRejectedValueOnce(new Error('weex -1054 FAILED_PRECONDITION order 998877'));

    const res: any = await executeRealCloseOnExchange('BTC/USDT', 'LONG', createCloseDeps());

    expect(mockCloseClient.createOrder).toHaveBeenCalledTimes(1);
    expect(res.success).toBe(false);
    expect(['NOT_EXECUTED', 'UNKNOWN']).toContain(res.executionState);
  });

  it('8. fetchPositions error (pre or post close) is NOT treated as position absence -> UNKNOWN', async () => {
    mockCloseClient.fetchPositions.mockRejectedValue(new Error('ETIMEDOUT fetching positions'));

    const preFailRes: any = await executeRealCloseOnExchange('BTC/USDT', 'LONG', createCloseDeps());
    expect(mockCloseClient.createOrder).not.toHaveBeenCalled();
    expect(preFailRes.success).toBe(false);
    expect(preFailRes.executionState).toBe('UNKNOWN');
    expect(preFailRes.needsReconciliation).toBe(true);

    mockCloseClient.fetchPositions
      .mockResolvedValueOnce([{ symbol: 'BTC/USDT:USDT', side: 'long', contracts: 2 }])
      .mockRejectedValue(new Error('503 Service Unavailable'));
    mockCloseClient.createOrder.mockResolvedValueOnce({
      id: 'close-post-pos-err',
      status: 'closed',
      average: 64100,
      filled: 2
    });

    const postFailRes: any = await executeRealCloseOnExchange('BTC/USDT', 'LONG', createCloseDeps());
    expect(postFailRes.success).toBe(false);
    expect(postFailRes.executionState).toBe('UNKNOWN');
    expect(postFailRes.needsReconciliation).toBe(true);
    expect(postFailRes.orderId).toBe('close-post-pos-err');
  });

  it('9. Confirmed ALREADY_FLAT creates 0 orders, invents no closePrice, sets reason=EXCHANGE_POSITION_ALREADY_FLAT and needsReconciliation=true', async () => {
    mockCloseClient.fetchPositions.mockResolvedValue([]);

    const res: any = await executeRealCloseOnExchange('BTC/USDT', 'LONG', createCloseDeps());

    expect(mockCloseClient.createOrder).not.toHaveBeenCalled();
    expect(res.success).toBe(false);
    expect(res.executionState).toBe('UNKNOWN');
    expect(res.reason).toBe('EXCHANGE_POSITION_ALREADY_FLAT');
    expect(res.needsReconciliation).toBe(true);
    expect(res.closePrice).toBeUndefined();
    expect(res.remainingContracts).toBe(0);
  });

  it('10. Full close with partial fill / non-zero remaining position does NOT become CONFIRMED_FULL_CLOSE', async () => {
    mockCloseClient.fetchPositions
      .mockResolvedValueOnce([{ symbol: 'BTC/USDT:USDT', side: 'long', contracts: 2 }])
      .mockResolvedValueOnce([{ symbol: 'BTC/USDT:USDT', side: 'long', contracts: 0.8 }]);
    mockCloseClient.createOrder.mockResolvedValueOnce({
      id: 'close-partial-rem',
      status: 'closed',
      average: 64150,
      filled: 1.2
    });

    const res: any = await executeRealCloseOnExchange('BTC/USDT', 'LONG', createCloseDeps());

    expect(res.success).toBe(false);
    expect(res.executionState).toBe('UNKNOWN');
    expect(res.needsReconciliation).toBe(true);
    expect(res.remainingContracts).toBeCloseTo(0.8, 6);
    expect(res.filledContracts).toBeCloseTo(1.2, 6);
  });

  it('11. Partial close confirms actual filledContracts and consistent remainingContracts', async () => {
    mockCloseClient.fetchPositions
      .mockResolvedValueOnce([{ symbol: 'BTC/USDT:USDT', side: 'short', contracts: 4 }])
      .mockResolvedValueOnce([{ symbol: 'BTC/USDT:USDT', side: 'short', contracts: 3 }]);
    mockCloseClient.createOrder.mockResolvedValueOnce({
      id: 'partial-ord-11',
      status: 'closed',
      average: 63500,
      filled: 1
    });

    const res: any = await executeRealPartialCloseOnExchange('BTC/USDT', 'SHORT', 0.25, createCloseDeps());

    expect(mockCloseClient.createOrder).toHaveBeenCalledTimes(1);
    expect(mockCloseClient.createOrder).toHaveBeenCalledWith(
      'BTC/USDT:USDT',
      'market',
      'buy',
      1,
      undefined,
      expect.objectContaining({ reduceOnly: true })
    );
    expect(res.executionState).toBe('CONFIRMED_PARTIAL_CLOSE');
    expect(res.success).toBe(true);
    expect(res.orderId).toBe('partial-ord-11');
    expect(res.closePrice).toBe(63500);
    expect(res.filledContracts).toBe(1);
    expect(res.remainingContracts).toBe(3);
    expect(res.needsReconciliation).toBe(false);
  });

  it('12. Order cleanup errors are surfaced via orderCleanupPending/warning and never claimed as close proof', async () => {
    mockCloseClient.fetchPositions.mockResolvedValue([]);
    mockCloseClient.cancelAllOrders.mockRejectedValue(new Error('Cleanup API failure'));
    mockCloseClient.fetchOpenOrders.mockResolvedValue([{ id: 'trig-1', symbol: 'BTC/USDT:USDT' }]);
    mockCloseClient.cancelOrder.mockRejectedValue(new Error('Cancel trigger failed'));

    const flatRes: any = await executeRealCloseOnExchange('BTC/USDT', 'LONG', createCloseDeps());

    expect(flatRes.success).toBe(false);
    expect(flatRes.executionState).toBe('UNKNOWN');
    expect(flatRes.needsReconciliation).toBe(true);
    expect(flatRes.reason).toBe('EXCHANGE_POSITION_ALREADY_FLAT');
    expect(flatRes.orderCleanupPending).toBe(true);
    expect(flatRes.warning).toBeTruthy();
  });

  it('Multi-account full close fails closed when a secondary account cannot confirm full close', async () => {
    globalSettingsRef = {
      exchangeApiConfig: {
        name: 'PrimaryCloseAcc',
        exchange: 'weex',
        apiKey: 'close_key_1',
        apiSecret: 'close_sec_1',
        isEnabled: true,
        multiAccounts: [
          {
            id: 'copy_1',
            name: 'CopyCloseAcc1',
            exchange: 'weex',
            apiKey: 'copy_key_1',
            apiSecret: 'copy_sec_1',
            isEnabled: true
          }
        ]
      }
    };

    const primaryClient = {
      ...mockCloseClient,
      fetchPositions: vi.fn()
        .mockResolvedValueOnce([{ symbol: 'BTC/USDT:USDT', side: 'long', contracts: 2 }])
        .mockResolvedValueOnce([]),
      createOrder: vi.fn().mockResolvedValueOnce({
        id: 'prim-close-1',
        status: 'closed',
        average: 64100,
        filled: 2
      })
    };
    const copyClient = {
      ...mockCloseClient,
      fetchPositions: vi.fn().mockResolvedValueOnce([{ symbol: 'BTC/USDT:USDT', side: 'long', contracts: 1 }]),
      createOrder: vi.fn().mockRejectedValueOnce(new Error('ETIMEDOUT on copy account'))
    };

    let ctorCalls = 0;
    (ccxt as any).weex = class {
      constructor() {
        ctorCalls++;
        return ctorCalls === 1 ? primaryClient : copyClient;
      }
    };

    const res: any = await executeRealCloseOnExchange('BTC/USDT', 'LONG', createCloseDeps());
    expect(res.success).toBe(false);
    expect(res.executionState).toBe('UNKNOWN');
    expect(res.needsReconciliation).toBe(true);
    expect(Array.isArray(res.accountOutcomes)).toBe(true);
    expect(res.accountOutcomes).toHaveLength(2);
  });
});

describe('P0-2b Close Attempt Idempotency & Strict Side Matching', () => {
  const baseMarket = {
    symbol: 'BTC/USDT:USDT',
    contractSize: 1,
    precision: { amount: 0.001 },
    limits: { amount: { min: 0.001 } }
  };

  let mockCloseClient: any;
  let globalSettingsRef: any;
  const originalCcxtWeex = (ccxt as any).weex;

  const createCloseDeps = () => ({
    isRealTradingAllowed: () => true,
    getGlobalSettings: () => globalSettingsRef,
    formatFuturesSymbol: (s: string) => (s.includes(':') ? s : `${s}:USDT`),
    enrichExchangeError: (err: any) => err?.message || String(err)
  });

  beforeEach(() => {
    resetCcxtClientPool();
    vi.clearAllMocks();
    delete process.env.OFFLINE_MODE;
    delete process.env.TEST_MODE;

    globalSettingsRef = {
      exchangeApiConfig: {
        name: 'PrimaryP02bAcc',
        exchange: 'weex',
        apiKey: 'p02b_key_1',
        apiSecret: 'p02b_sec_1',
        password: 'p02b_pw_1',
        isEnabled: true
      }
    };

    mockCloseClient = {
      id: 'weex',
      markets: {
        'BTC/USDT:USDT': baseMarket,
        'BTC/USDT': baseMarket
      },
      market: vi.fn((s: string) => mockCloseClient.markets[s] || baseMarket),
      has: {
        cancelAllOrders: true,
        fetchOpenOrders: true,
        setMarginMode: false,
        setLeverage: false
      },
      loadMarkets: vi.fn().mockResolvedValue({}),
      fetchPositions: vi.fn(),
      fetchOpenOrders: vi.fn().mockResolvedValue([]),
      cancelAllOrders: vi.fn().mockResolvedValue({}),
      cancelOrder: vi.fn().mockResolvedValue({}),
      createOrder: vi.fn(),
      fetchOrder: vi.fn(),
      fetchMyTrades: vi.fn(),
      amountToPrecision: vi.fn((_sym: string, amt: number) => String(Number(amt.toFixed(4))))
    };

    (ccxt as any).weex = class {
      constructor() {
        return mockCloseClient;
      }
    };
  });

  afterAll(() => {
    (ccxt as any).weex = originalCcxtWeex;
    resetCcxtClientPool();
  });

  it('1. Sequential duplicate full close with same closeAttemptId invokes createOrder once and returns saved CONFIRMED outcome', async () => {
    mockCloseClient.fetchPositions
      .mockResolvedValueOnce([{ symbol: 'BTC/USDT:USDT', side: 'long', contracts: 2 }])
      .mockResolvedValueOnce([]);
    mockCloseClient.createOrder.mockResolvedValueOnce({
      id: 'dup-full-seq-1',
      status: 'closed',
      average: 64100,
      filled: 2
    });

    const attemptId = `p02b-seq-full-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const first: any = await executeRealCloseOnExchange('BTC/USDT', 'LONG', createCloseDeps(), { closeAttemptId: attemptId });
    const second: any = await executeRealCloseOnExchange('BTC/USDT', 'LONG', createCloseDeps(), { closeAttemptId: attemptId });

    expect(mockCloseClient.createOrder).toHaveBeenCalledTimes(1);
    expect(first.success).toBe(true);
    expect(first.executionState).toBe('CONFIRMED_FULL_CLOSE');
    expect(second.success).toBe(true);
    expect(second.executionState).toBe('CONFIRMED_FULL_CLOSE');
    expect(second.orderId).toBe('dup-full-seq-1');
    expect(second.closePrice).toBe(64100);
    expect(second.filledContracts).toBe(2);
    expect(second.remainingContracts).toBe(0);
    expect(second.needsReconciliation).toBe(false);
  });

  it('2. Concurrent duplicate full close with same closeAttemptId invokes createOrder once', async () => {
    mockCloseClient.fetchPositions
      .mockResolvedValueOnce([{ symbol: 'BTC/USDT:USDT', side: 'long', contracts: 2 }])
      .mockResolvedValueOnce([]);
    mockCloseClient.createOrder.mockImplementationOnce(async () => {
      await new Promise((r) => setTimeout(r, 25));
      return {
        id: 'dup-full-conc-1',
        status: 'closed',
        average: 64250,
        filled: 2
      };
    });

    const attemptId = `p02b-conc-full-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const deps = createCloseDeps();
    const [r1, r2]: any[] = await Promise.all([
      executeRealCloseOnExchange('BTC/USDT', 'LONG', deps, { closeAttemptId: attemptId }),
      executeRealCloseOnExchange('BTC/USDT', 'LONG', deps, { closeAttemptId: attemptId })
    ]);

    expect(mockCloseClient.createOrder).toHaveBeenCalledTimes(1);
    expect(r1.orderId).toBe('dup-full-conc-1');
    expect(r2.orderId).toBe('dup-full-conc-1');
    expect(r1.executionState).toBe('CONFIRMED_FULL_CLOSE');
    expect(r2.executionState).toBe('CONFIRMED_FULL_CLOSE');
  });

  it('3. Duplicate partial close with same closeAttemptId invokes createOrder once', async () => {
    mockCloseClient.fetchPositions
      .mockResolvedValueOnce([{ symbol: 'BTC/USDT:USDT', side: 'short', contracts: 4 }])
      .mockResolvedValueOnce([{ symbol: 'BTC/USDT:USDT', side: 'short', contracts: 3 }]);
    mockCloseClient.createOrder.mockResolvedValueOnce({
      id: 'dup-part-1',
      status: 'closed',
      average: 63500,
      filled: 1
    });

    const attemptId = `p02b-part-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const first: any = await executeRealPartialCloseOnExchange('BTC/USDT', 'SHORT', 0.25, createCloseDeps(), { closeAttemptId: attemptId });
    const second: any = await executeRealPartialCloseOnExchange('BTC/USDT', 'SHORT', 0.25, createCloseDeps(), { closeAttemptId: attemptId });

    expect(mockCloseClient.createOrder).toHaveBeenCalledTimes(1);
    expect(first.executionState).toBe('CONFIRMED_PARTIAL_CLOSE');
    expect(second.executionState).toBe('CONFIRMED_PARTIAL_CLOSE');
    expect(second.orderId).toBe('dup-part-1');
    expect(second.remainingContracts).toBe(3);
  });

  it('4. Multi-account duplicate closeAttemptId invokes at most 1 createOrder per enabled account', async () => {
    globalSettingsRef = {
      exchangeApiConfig: {
        name: 'PrimaryMultiP02b',
        exchange: 'weex',
        apiKey: 'multi_p02b_k1',
        apiSecret: 'multi_p02b_s1',
        isEnabled: true,
        multiAccounts: [
          {
            id: 'copy_p02b_1',
            name: 'CopyMultiP02b',
            exchange: 'weex',
            apiKey: 'multi_p02b_k2',
            apiSecret: 'multi_p02b_s2',
            isEnabled: true
          }
        ]
      }
    };

    const acc1Client = {
      ...mockCloseClient,
      fetchPositions: vi.fn()
        .mockResolvedValueOnce([{ symbol: 'BTC/USDT:USDT', side: 'long', contracts: 2 }])
        .mockResolvedValueOnce([]),
      createOrder: vi.fn().mockResolvedValue({
        id: 'multi-ord-1',
        status: 'closed',
        average: 64100,
        filled: 2
      })
    };
    const acc2Client = {
      ...mockCloseClient,
      fetchPositions: vi.fn()
        .mockResolvedValueOnce([{ symbol: 'BTC/USDT:USDT', side: 'long', contracts: 1 }])
        .mockResolvedValueOnce([]),
      createOrder: vi.fn().mockResolvedValue({
        id: 'multi-ord-2',
        status: 'closed',
        average: 64110,
        filled: 1
      })
    };

    let ctorCount = 0;
    (ccxt as any).weex = class {
      constructor() {
        ctorCount++;
        return ctorCount === 1 ? acc1Client : acc2Client;
      }
    };

    const attemptId = `p02b-multi-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const first: any = await executeRealCloseOnExchange('BTC/USDT', 'LONG', createCloseDeps(), { closeAttemptId: attemptId });
    const second: any = await executeRealCloseOnExchange('BTC/USDT', 'LONG', createCloseDeps(), { closeAttemptId: attemptId });

    expect(acc1Client.createOrder).toHaveBeenCalledTimes(1);
    expect(acc2Client.createOrder).toHaveBeenCalledTimes(1);
    expect(first.success).toBe(true);
    expect(second.success).toBe(true);
    expect(second.multiAccountExecutedCount).toBe(2);
    expect(second.orderId).toBe('multi-ord-1');
  });

  it('4b. Reusing closeAttemptId with conflicting parameters fails closed without another order', async () => {
    mockCloseClient.fetchPositions
      .mockResolvedValueOnce([{ symbol: 'BTC/USDT:USDT', side: 'long', contracts: 2 }])
      .mockResolvedValueOnce([]);
    mockCloseClient.createOrder.mockResolvedValueOnce({
      id: 'close-attempt-conflict',
      status: 'closed',
      average: 64100,
      filled: 2
    });
    const attemptId = `p02b-conflict-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

    const first: any = await executeRealCloseOnExchange('BTC/USDT', 'LONG', createCloseDeps(), { closeAttemptId: attemptId });
    const conflict: any = await executeRealCloseOnExchange('BTC/USDT', 'LONG', createCloseDeps(), {
      closeAttemptId: attemptId,
      requestedContracts: 1
    });

    expect(first.executionState).toBe('CONFIRMED_FULL_CLOSE');
    expect(conflict.success).toBe(false);
    expect(conflict.executionState).toBe('UNKNOWN');
    expect(conflict.needsReconciliation).toBe(true);
    expect(conflict.reason).toBe('CLOSE_ATTEMPT_CONFLICT');
    expect(mockCloseClient.createOrder).toHaveBeenCalledTimes(1);
  });

  it('5. Strict side matching: LONG/SHORT mismatch does NOT call createOrder or cleanup and returns NOT_EXECUTED/POSITION_SIDE_MISMATCH for full & partial', async () => {
    // Full close LONG when only SHORT exists
    mockCloseClient.fetchPositions.mockResolvedValueOnce([{ symbol: 'BTC/USDT:USDT', side: 'short', contracts: 3 }]);
    const fullLongMismatch: any = await executeRealCloseOnExchange('BTC/USDT', 'LONG', createCloseDeps());
    expect(mockCloseClient.createOrder).not.toHaveBeenCalled();
    expect(mockCloseClient.cancelAllOrders).not.toHaveBeenCalled();
    expect(fullLongMismatch.success).toBe(false);
    expect(fullLongMismatch.executionState).toBe('NOT_EXECUTED');
    expect(fullLongMismatch.needsReconciliation).toBe(false);
    expect(fullLongMismatch.reason).toBe('POSITION_SIDE_MISMATCH');

    // Full close SHORT when only LONG exists
    mockCloseClient.fetchPositions.mockResolvedValueOnce([{ symbol: 'BTC/USDT:USDT', side: 'long', contracts: 2 }]);
    const fullShortMismatch: any = await executeRealCloseOnExchange('BTC/USDT', 'SHORT', createCloseDeps());
    expect(mockCloseClient.createOrder).not.toHaveBeenCalled();
    expect(mockCloseClient.cancelAllOrders).not.toHaveBeenCalled();
    expect(fullShortMismatch.success).toBe(false);
    expect(fullShortMismatch.executionState).toBe('NOT_EXECUTED');
    expect(fullShortMismatch.needsReconciliation).toBe(false);
    expect(fullShortMismatch.reason).toBe('POSITION_SIDE_MISMATCH');

    // Partial close LONG when only SHORT exists
    mockCloseClient.fetchPositions.mockResolvedValueOnce([{ symbol: 'BTC/USDT:USDT', side: 'short', contracts: 3 }]);
    const partLongMismatch: any = await executeRealPartialCloseOnExchange('BTC/USDT', 'LONG', 0.5, createCloseDeps());
    expect(mockCloseClient.createOrder).not.toHaveBeenCalled();
    expect(mockCloseClient.cancelAllOrders).not.toHaveBeenCalled();
    expect(partLongMismatch.success).toBe(false);
    expect(partLongMismatch.executionState).toBe('NOT_EXECUTED');
    expect(partLongMismatch.needsReconciliation).toBe(false);
    expect(partLongMismatch.reason).toBe('POSITION_SIDE_MISMATCH');

    // Partial close SHORT when only LONG exists
    mockCloseClient.fetchPositions.mockResolvedValueOnce([{ symbol: 'BTC/USDT:USDT', side: 'long', contracts: 2 }]);
    const partShortMismatch: any = await executeRealPartialCloseOnExchange('BTC/USDT', 'SHORT', 0.5, createCloseDeps());
    expect(mockCloseClient.createOrder).not.toHaveBeenCalled();
    expect(mockCloseClient.cancelAllOrders).not.toHaveBeenCalled();
    expect(partShortMismatch.success).toBe(false);
    expect(partShortMismatch.executionState).toBe('NOT_EXECUTED');
    expect(partShortMismatch.needsReconciliation).toBe(false);
    expect(partShortMismatch.reason).toBe('POSITION_SIDE_MISMATCH');
  });

  it('6. Missing/unknown/ambiguous exchange position side returns UNKNOWN with zero createOrder; unknown trade side returns NOT_EXECUTED without buy/sell coercion', async () => {
    mockCloseClient.fetchPositions.mockResolvedValueOnce([{ symbol: 'BTC/USDT:USDT', contracts: 2 }]); // missing side
    const missingSideRes: any = await executeRealCloseOnExchange('BTC/USDT', 'LONG', createCloseDeps());
    expect(mockCloseClient.createOrder).not.toHaveBeenCalled();
    expect(missingSideRes.success).toBe(false);
    expect(missingSideRes.executionState).toBe('UNKNOWN');
    expect(missingSideRes.needsReconciliation).toBe(true);

    mockCloseClient.fetchPositions.mockResolvedValueOnce([{ symbol: 'BTC/USDT:USDT', side: 'both', contracts: 2 }]);
    const unknownExSideRes: any = await executeRealPartialCloseOnExchange('BTC/USDT', 'SHORT', 0.5, createCloseDeps());
    expect(mockCloseClient.createOrder).not.toHaveBeenCalled();
    expect(unknownExSideRes.success).toBe(false);
    expect(unknownExSideRes.executionState).toBe('UNKNOWN');
    expect(unknownExSideRes.needsReconciliation).toBe(true);

    const invalidTradeSide: any = await executeRealCloseOnExchange('BTC/USDT', 'SIDEWAYS' as any, createCloseDeps());
    expect(mockCloseClient.createOrder).not.toHaveBeenCalled();
    expect(invalidTradeSide.success).toBe(false);
    expect(invalidTradeSide.executionState).toBe('NOT_EXECUTED');
    expect(invalidTradeSide.needsReconciliation).toBe(false);
  });

  it('7. Hedge mode: post-close opposite-side position does NOT count as remaining exposure of closed side', async () => {
    mockCloseClient.fetchPositions
      .mockResolvedValueOnce([
        { symbol: 'BTC/USDT:USDT', side: 'long', contracts: 2 },
        { symbol: 'BTC/USDT:USDT', side: 'short', contracts: 3 }
      ])
      .mockResolvedValueOnce([
        { symbol: 'BTC/USDT:USDT', side: 'short', contracts: 3 }
      ]);
    mockCloseClient.createOrder.mockResolvedValueOnce({
      id: 'hedge-close-long-1',
      status: 'closed',
      average: 64400,
      filled: 2
    });

    const res: any = await executeRealCloseOnExchange('BTC/USDT', 'BUY', createCloseDeps());
    expect(mockCloseClient.createOrder).toHaveBeenCalledWith(
      'BTC/USDT:USDT',
      'market',
      'sell',
      2,
      undefined,
      expect.objectContaining({ reduceOnly: true })
    );
    expect(res.success).toBe(true);
    expect(res.executionState).toBe('CONFIRMED_FULL_CLOSE');
    expect(res.remainingContracts).toBe(0);
    expect(res.needsReconciliation).toBe(false);
  });

  it('8. Durable closeAttemptId guard: reserves BEFORE cleanup/createOrder, survives restart (replay & IN_FLIGHT -> UNKNOWN), and writes zero secrets', async () => {
    const os = await import('os');
    const fs = await import('fs');
    const path = await import('path');
    const { AtomicStateStore } = await import('../atomicDbSaver.ts');
    const { RealCloseAttemptGuard } = await import('./realCloseAttemptGuard.ts');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p02b-close-guard-'));
    const storeFile = path.join(tmpDir, 'attempts.json');

    try {
      // A) Verify IN_FLIGHT is persisted on disk BEFORE cancelAllOrders & createOrder run, and survives restart
      let sawInFlightBeforeCleanup = false;
      let sawInFlightBeforeCreateOrder = false;

      mockCloseClient.fetchPositions
        .mockResolvedValueOnce([{ symbol: 'BTC/USDT:USDT', side: 'long', contracts: 2 }])
        .mockResolvedValueOnce([]);
      mockCloseClient.cancelAllOrders.mockImplementation(async () => {
        if (fs.existsSync(storeFile)) {
          const disk = JSON.parse(fs.readFileSync(storeFile, 'utf-8'));
          const vals: any[] = Object.values(disk.attempts || {});
          if (vals.some((r) => r.closeAttemptId === 'restart-seq-1' && r.status === 'IN_FLIGHT')) {
            sawInFlightBeforeCleanup = true;
          }
        }
        return {};
      });
      mockCloseClient.createOrder.mockImplementationOnce(async () => {
        if (fs.existsSync(storeFile)) {
          const disk = JSON.parse(fs.readFileSync(storeFile, 'utf-8'));
          const vals: any[] = Object.values(disk.attempts || {});
          if (vals.some((r) => r.closeAttemptId === 'restart-seq-1' && r.status === 'IN_FLIGHT')) {
            sawInFlightBeforeCreateOrder = true;
          }
        }
        return {
          id: 'restart-ord-1',
          status: 'closed',
          average: 64555,
          filled: 2,
          info: { secretLeakCheck: 'should-not-persist-in-journal' }
        };
      });

      const guard1 = new RealCloseAttemptGuard(new AtomicStateStore(storeFile, { maxBackups: 2 }));
      const deps1: any = { ...createCloseDeps(), closeAttemptGuard: guard1 };
      const first: any = await executeRealCloseOnExchange('BTC/USDT', 'LONG', deps1, { closeAttemptId: 'restart-seq-1' });

      expect(sawInFlightBeforeCleanup).toBe(true);
      expect(sawInFlightBeforeCreateOrder).toBe(true);
      expect(first.success).toBe(true);
      expect(first.executionState).toBe('CONFIRMED_FULL_CLOSE');
      expect(mockCloseClient.createOrder).toHaveBeenCalledTimes(1);

      // Simulate restart with fresh RealCloseAttemptGuard on the same file
      const guard2 = new RealCloseAttemptGuard(new AtomicStateStore(storeFile, { maxBackups: 2 }));
      const deps2: any = { ...createCloseDeps(), closeAttemptGuard: guard2 };
      const replayedAfterRestart: any = await executeRealCloseOnExchange('BTC/USDT', 'LONG', deps2, { closeAttemptId: 'restart-seq-1' });

      expect(mockCloseClient.createOrder).toHaveBeenCalledTimes(1);
      expect(replayedAfterRestart.success).toBe(true);
      expect(replayedAfterRestart.executionState).toBe('CONFIRMED_FULL_CLOSE');
      expect(replayedAfterRestart.orderId).toBe('restart-ord-1');
      expect(replayedAfterRestart.closePrice).toBe(64555);
      expect(replayedAfterRestart.remainingContracts).toBe(0);

      // B) Seed an unfinished IN_FLIGHT record on disk (crashed process) -> restart MUST fail closed as UNKNOWN with 0 exchange calls
      const crashStore = new AtomicStateStore(storeFile, { maxBackups: 2 });
      const { computeAccountFingerprint } = await import('./realCloseAttemptGuard.ts');
      const fp = computeAccountFingerprint(globalSettingsRef.exchangeApiConfig);
      await crashStore.saveState((prev: any) => ({
        ...prev,
        schemaVersion: 1,
        attempts: {
          ...(prev?.attempts || {}),
          [`crashed-attempt-99::${fp}`]: {
            attemptKey: `crashed-attempt-99::${fp}`,
            kind: 'FULL',
            closeAttemptId: 'crashed-attempt-99',
            symbol: 'BTC/USDT:USDT',
            side: 'LONG',
            accountFingerprint: fp,
            status: 'IN_FLIGHT',
            createdAt: Date.now() - 5000,
            updatedAt: Date.now() - 5000
          }
        }
      }));

      mockCloseClient.createOrder.mockClear();
      mockCloseClient.cancelAllOrders.mockClear();
      const guardAfterCrash = new RealCloseAttemptGuard(new AtomicStateStore(storeFile, { maxBackups: 2 }));
      const depsAfterCrash: any = { ...createCloseDeps(), closeAttemptGuard: guardAfterCrash };
      const crashReplay: any = await executeRealCloseOnExchange('BTC/USDT', 'LONG', depsAfterCrash, {
        closeAttemptId: 'crashed-attempt-99'
      });

      expect(mockCloseClient.createOrder).not.toHaveBeenCalled();
      expect(mockCloseClient.cancelAllOrders).not.toHaveBeenCalled();
      expect(crashReplay.success).toBe(false);
      expect(crashReplay.executionState).toBe('UNKNOWN');
      expect(crashReplay.needsReconciliation).toBe(true);
      expect(crashReplay.reason).toBe('CLOSE_ATTEMPT_IN_FLIGHT_OR_UNFINALIZED');

      // C) Raw journal on disk MUST contain zero secrets / raw exchange payloads / clients
      const rawDisk = fs.readFileSync(storeFile, 'utf-8');
      expect(rawDisk).not.toContain('p02b_key_1');
      expect(rawDisk).not.toContain('p02b_sec_1');
      expect(rawDisk).not.toContain('p02b_pw_1');
      expect(rawDisk).not.toContain('"apiKey"');
      expect(rawDisk).not.toContain('"apiSecret"');
      expect(rawDisk).not.toContain('"password"');
      expect(rawDisk).not.toContain('"credentials"');
      expect(rawDisk).not.toContain('"config"');
      expect(rawDisk).not.toContain('"client"');
      expect(rawDisk).not.toContain('"data":');
      expect(rawDisk).not.toContain('should-not-persist-in-journal');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
