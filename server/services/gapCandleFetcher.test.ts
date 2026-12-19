import { describe, expect, it, vi } from 'vitest';
import { fetchGapCandles } from './gapCandleFetcher.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const BASE = Date.UTC(2026, 0, 1);

function makeHistory(fromTs: number, toTs: number): number[][] {
  const candles: number[][] = [];
  for (let timestamp = fromTs; timestamp <= toTs; timestamp += MINUTE) {
    candles.push([timestamp, 100, 101, 99, 100, 10]);
  }
  return candles;
}

function makePagedExchange(history: number[][], inclusiveSince: boolean) {
  return {
    markets: {
      'BTC/USDT:USDT': { id: 'BTCUSDT', symbol: 'BTC/USDT:USDT', swap: true, linear: true }
    },
    loadMarkets: vi.fn().mockResolvedValue({}),
    fetchOHLCV: vi.fn(async (_symbol: string, _timeframe: string, since?: number, limit?: number) => {
      const start = typeof since === 'number' ? since : 0;
      return history
        .filter(candle => inclusiveSince ? candle[0] >= start : candle[0] > start)
        .slice(0, Math.min(limit || 100, 100));
    })
  };
}

function expectConsecutiveCoverage(candles: number[][], firstOpenTime: number, lastOpenTime: number) {
  expect(candles[0]?.[0]).toBe(firstOpenTime);
  expect(candles[candles.length - 1]?.[0]).toBe(lastOpenTime);
  expect(new Set(candles.map(candle => candle[0])).size).toBe(candles.length);
  for (let index = 1; index < candles.length; index++) {
    expect(candles[index][0]).toBe(candles[index - 1][0] + MINUTE);
  }
}

describe('gapCandleFetcher WEEX pagination', () => {
  it('covers a 12h window across 100-candle exclusive pages without skipping boundaries', async () => {
    const fromTs = BASE;
    const toTs = fromTs + 12 * HOUR;
    const history = makeHistory(fromTs - MINUTE, toTs + MINUTE);
    const exchange = makePagedExchange(history, false);

    const result = await fetchGapCandles(exchange, 'BTC/USDT', fromTs, toTs);

    expect(result).toMatchObject({ ok: true, complete: true, timeframe: '1m' });
    expect(exchange.fetchOHLCV).toHaveBeenCalledTimes(8);
    expect(result.candles).toHaveLength(722);
    expectConsecutiveCoverage(result.candles!, fromTs, toTs + MINUTE);
    expect(exchange.fetchOHLCV.mock.calls[1][2]).toBe(history[100][0]);
  });

  it('deduplicates inclusive pages while preserving the same consecutive coverage', async () => {
    const fromTs = BASE;
    const toTs = fromTs + 12 * HOUR;
    const history = makeHistory(fromTs - MINUTE, toTs + MINUTE);
    const exchange = makePagedExchange(history, true);

    const result = await fetchGapCandles(exchange, 'BTC/USDT', fromTs, toTs);

    expect(result).toMatchObject({ ok: true, complete: true, timeframe: '1m' });
    expect(exchange.fetchOHLCV).toHaveBeenCalledTimes(8);
    expect(result.candles).toHaveLength(723);
    expectConsecutiveCoverage(result.candles!, fromTs - MINUTE, toTs + MINUTE);
    expect(exchange.fetchOHLCV.mock.calls[1][2]).toBe(history[99][0]);
  });
});
