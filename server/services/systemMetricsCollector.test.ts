import { describe, it, expect } from 'vitest';
import { SystemMetricsCollector } from './systemMetricsCollector.ts';

describe('SystemMetricsCollector', () => {
  it('manages execution locks safely', () => {
    const collector = new SystemMetricsCollector();
    
    expect(collector.acquireExecutionLock('BTC/USDT')).toBe(true);
    // Second acquisition for the same symbol should be blocked
    expect(collector.acquireExecutionLock('BTC/USDT')).toBe(false);
    expect(collector.acquireExecutionLock('BTCUSDT')).toBe(false);

    // Another symbol should succeed
    expect(collector.acquireExecutionLock('ETH/USDT')).toBe(true);

    // Release lock
    collector.releaseExecutionLock('BTC/USDT');
    expect(collector.acquireExecutionLock('BTC/USDT')).toBe(true);

    collector.dispose();
  });

  it('tracks successful and failed pings without inventing telemetry', async () => {
    const collector = new SystemMetricsCollector();
    try {
      expect(collector.getCurrentExchangePingMs()).toBeNull();
      expect(collector.getExchangePingHistory()).toEqual([]);
      expect(collector.getExchangePingHealth().status).toBe('NEVER_MEASURED');

      const mockClient = {
        has: { fetchTime: true },
        fetchTime: async () => Date.now()
      } as any;

      const ping = await collector.pingExchange(mockClient);
      expect(ping).toBeTypeOf('number');
      expect(collector.getExchangePingHistory()).toHaveLength(1);
      expect(collector.getExchangePingHealth().status).toBe('HEALTHY');

      const historyCopy = collector.getExchangePingHistory();
      historyCopy.length = 0;
      expect(collector.getExchangePingHistory()).toHaveLength(1);

      const failedClient = {
        has: { fetchTime: false, fetchStatus: true },
        fetchStatus: async () => { throw new Error('synthetic ping failure'); },
        fetchBalance: async () => { throw new Error('must not use fallback after rejection'); }
      } as any;
      await expect(collector.pingExchange(failedClient)).resolves.toBeNull();
      expect(collector.getCurrentExchangePingMs()).toBeNull();
      expect(collector.getExchangePingHistory()).toHaveLength(1);
      expect(collector.getExchangePingHealth()).toMatchObject({
        status: 'FAILED',
        currentPingMs: null,
        consecutiveFailures: 1
      });
    } finally {
      collector.dispose();
    }
  });

  it('measures finite non-negative event loop lag', async () => {
    const collector = new SystemMetricsCollector();
    await new Promise((r) => setTimeout(r, 35));
    const lag = collector.getEventLoopLagMs();
    expect(Number.isFinite(lag)).toBe(true);
    expect(lag).toBeGreaterThanOrEqual(0);
    collector.dispose();
  });
});
