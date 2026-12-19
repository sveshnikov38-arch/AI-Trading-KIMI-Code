import { describe, it, expect, vi } from 'vitest';
import { ExchangeExecutionService } from './exchangeExecutionService.ts';

describe('ExchangeExecutionService', () => {
  it('allows private read-only client construction without weakening the execution guard', () => {
    vi.stubEnv('OFFLINE_MODE', '0');
    vi.stubEnv('TEST_MODE', '0');
    try {
      const service = new ExchangeExecutionService({
        isRealTradingAllowed: () => false,
        getGlobalSettings: () => ({ exchangeApiConfig: { isEnabled: true } }),
        saveSettings: vi.fn(),
        autopilotFailedSymbols: new Set(),
        isWeexApiSupported: () => true,
        formatFuturesSymbol: (s: string) => s,
        enrichExchangeError: (e: any) => String(e)
      });
      const config = { exchange: 'weex', apiKey: 'unit-key', apiSecret: 'unit-secret', password: 'unit-passphrase' };

      expect(service.getCcxtClient(config)).toBeNull();
      const readOnlyClient = service.getReadOnlyCcxtClient(config);
      expect(readOnlyClient).not.toBeNull();
      expect(readOnlyClient.options.defaultType).toBe('swap');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('initializes telemetry state and handles ping measurements safely', async () => {
    const mockDeps: any = {
      isRealTradingAllowed: () => false,
      getGlobalSettings: () => ({ exchangeApiConfig: { isEnabled: false } }),
      saveSettings: vi.fn(),
      autopilotFailedSymbols: new Set(),
      isWeexApiSupported: () => true,
      formatFuturesSymbol: (s: string) => s,
      enrichExchangeError: (e: any) => String(e),
      onTradePermissionDenied: vi.fn()
    };

    const service = new ExchangeExecutionService(mockDeps);
    expect(service.getCurrentExchangePingMs()).toBeNull();
    expect(service.getExchangePingHistory()).toEqual([]);
    expect(service.getExchangePingHealth()).toMatchObject({
      status: 'NOT_CONFIGURED',
      configured: false,
      currentPingMs: null,
      lastAttemptAt: null,
      consecutiveFailures: 0
    });

    await service.pingExchangeServer();
    expect(service.getCurrentExchangePingMs()).toBeNull();
    expect(service.getExchangePingHealth().status).toBe('NOT_CONFIGURED');
    expect(service.getExchangePingHistory()).toEqual([]);
  });

  it('records only successful ping requests and recovers from a failed fallback request', async () => {
    const service = new ExchangeExecutionService({
      isRealTradingAllowed: () => false,
      getGlobalSettings: () => ({
        exchangeApiConfig: { isEnabled: true, apiKey: 'unit-key', apiSecret: 'unit-secret' }
      }),
      saveSettings: vi.fn(),
      autopilotFailedSymbols: new Set(),
      isWeexApiSupported: () => true,
      formatFuturesSymbol: (s: string) => s,
      enrichExchangeError: (e: any) => String(e)
    });
    const fetchStatus = vi.fn()
      .mockRejectedValueOnce(new Error('synthetic ping failure'))
      .mockResolvedValueOnce({ status: 'ok' });
    const client = {
      has: { fetchTime: false, fetchStatus: true },
      fetchStatus,
      fetchBalance: vi.fn()
    };
    vi.spyOn(service, 'getReadOnlyCcxtClient').mockReturnValue(client as any);

    expect(service.getExchangePingHealth().status).toBe('NEVER_MEASURED');
    await service.pingExchangeServer();
    expect(fetchStatus).toHaveBeenCalledTimes(1);
    expect(client.fetchBalance).not.toHaveBeenCalled();
    expect(service.getCurrentExchangePingMs()).toBeNull();
    expect(service.getExchangePingHistory()).toEqual([]);
    expect(service.getExchangePingHealth()).toMatchObject({
      status: 'FAILED',
      currentPingMs: null,
      consecutiveFailures: 1,
      lastErrorCode: 'PING_REQUEST_FAILED'
    });

    await service.pingExchangeServer();
    expect(service.getCurrentExchangePingMs()).toBeTypeOf('number');
    expect(service.getExchangePingHistory()).toHaveLength(1);
    expect(service.getExchangePingHealth()).toMatchObject({
      status: 'HEALTHY',
      consecutiveFailures: 0,
      lastErrorCode: null
    });

    const historyCopy = service.getExchangePingHistory();
    historyCopy.length = 0;
    expect(service.getExchangePingHistory()).toHaveLength(1);
    service.stopPingMonitor();
  });
});
