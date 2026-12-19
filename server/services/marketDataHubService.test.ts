import { describe, it, expect, vi } from 'vitest';
import { MarketDataHubService } from './marketDataHubService.ts';

describe('MarketDataHubService', () => {
  it('applies saved WEEX credentials to the shared market client and restores safe public fallback', () => {
    const hub = new MarketDataHubService({} as any);
    const client: any = hub.getExchangeInstance('weex');

    expect(hub.configureWeexCredentials({
      exchange: 'weex',
      apiKey: 'unit-key',
      apiSecret: 'unit-secret',
      password: 'unit-passphrase',
      isEnabled: true
    })).toBe(true);
    expect(client.apiKey).toBe('unit-key');
    expect(client.secret).toBe('unit-secret');
    expect(client.password).toBe('unit-passphrase');
    expect(client.options.defaultType).toBe('swap');

    expect(hub.configureWeexCredentials({
      exchange: 'weex',
      apiKey: '',
      apiSecret: '',
      password: '',
      isEnabled: false
    })).toBe(false);
    expect(client.apiKey).toBe('');
    expect(client.secret).toBe('');
    expect(client.password).toBe('');
    expect(hub.getExchangeInstance('weex')).toBe(client);
  });

  it('correctly initializes exchanges, symbols, and provides findTickerInMap', async () => {
    const mockDeps: any = {
      getGlobalCcxtTickers: () => ({}),
      getWsTickers: () => ({ Weex: {} }),
      getApiHealth: () => ({}),
      getGlobalLiquidations: () => ({}),
      getGlobalWhales: () => ({}),
      getGlobalPumps: () => new Set<string>(),
      getGlobalCvd: () => ({}),
      getCacheSignals: () => ({}),
      getVirtualTrades: () => [],
      updateSignalsCache: vi.fn(),
      updateTrueOHLCV: vi.fn(),
      updateLocalCandlesForSymbol: vi.fn(),
      emitPriceUpdate: vi.fn(),
      logStructured: vi.fn()
    };

    const hub = new MarketDataHubService(mockDeps);
    expect(hub.getPairs().length).toBeGreaterThan(10);
    expect(Object.keys(hub.getCcxtExchanges())).toEqual(['weex']);
    expect(hub.getExchangeInstance('weex')).toBeDefined();
    expect(hub.getExchangeInstance('okx')).toBeNull();

    // Test findTickerInMap variations
    const tickers = {
      'BTC/USDT': { last: 65000 },
      'ETH_USDT': { last: 3500 },
      'SOLUSDT': { last: 150 }
    };

    expect(hub.findTickerInMap('BTC/USDT', tickers)?.last).toBe(65000);
    expect(hub.findTickerInMap('ETH/USDT', tickers)?.last).toBe(3500);
    expect(hub.findTickerInMap('SOL/USDT', tickers)?.last).toBe(150);
    expect(hub.findTickerInMap('NONEXISTENT/USDT', tickers)).toBeNull();

    // Test getExchangeLink
    const link = hub.getExchangeLink('weex', 'BTC/USDT');
    expect(link).toContain('weex.com');

    // Test cleanSymbol and normalizeSymbol
    expect(hub.cleanSymbol('BTC/USDT:USDT')).toBe('BTCUSDT');
    expect(hub.normalizeSymbol('BTC_USDT')).toBe('BTCUSDT');

    // Test getTickerSyncContext
    const ctx = hub.getTickerSyncContext();
    expect(ctx.getCcxtExchanges()).toBe(hub.getCcxtExchanges());

    // Test price emission throttling
    hub.throttlePriceEmit();
    expect(mockDeps.emitPriceUpdate).toHaveBeenCalled();

    // Test offline market initialization
    process.env.TEST_MODE = '1';
    await hub.initMarkets();
  });
});
