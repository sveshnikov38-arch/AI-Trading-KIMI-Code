import { describe, expect, it, vi } from 'vitest';
import {
  fetchWeexPublicCandles,
  normalizeWeexContractSymbol,
  parseWeexKlines
} from './weexPublicCandles.ts';

describe('WEEX public chart candles', () => {
  it('normalizes WEEX swap symbols without duplicate quote suffixes', () => {
    expect(normalizeWeexContractSymbol('BTC/USDT:USDT')).toBe('BTCUSDT');
    expect(normalizeWeexContractSymbol('BTCUSDT')).toBe('BTCUSDT');
    expect(normalizeWeexContractSymbol('HYPE/USDT')).toBe('HYPEUSDT');
    expect(normalizeWeexContractSymbol('PEPE/USDT:USDT')).toBe('1000PEPEUSDT');
    expect(normalizeWeexContractSymbol('1000PEPE/USDT:USDT')).toBe('1000PEPEUSDT');
  });

  it('parses real OHLCV rows, sorts them and removes duplicate timestamps', () => {
    const candles = parseWeexKlines([
      [1700000060000, '11', '13', '10', '12', '120'],
      [1700000000000, '9', '11', '8', '10', '100'],
      [1700000060000, '11', '14', '10', '13', '125'],
      [1700000120000, 'bad', '1', '1', '1', '1']
    ]);

    expect(candles).toEqual([
      { time: 1700000000, open: 9, high: 11, low: 8, close: 10, value: 100 },
      { time: 1700000060, open: 11, high: 14, low: 10, close: 13, value: 125 }
    ]);
  });

  it('supports an envelope response and rejects malformed financial values', () => {
    const candles = parseWeexKlines({ data: [
      [1700000000, 10, 12, 9, 11, 50],
      [1700000060, 11, 8, 9, 10, 20],
      [1700000120, 10, 12, 9, 11, -1]
    ] });
    expect(candles).toHaveLength(1);
    expect(candles[0].time).toBe(1700000000);
  });

  it('uses only the official public endpoint without credentials or custom headers', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => [[1700000000000, '10', '12', '9', '11', '50']]
    });

    const result = await fetchWeexPublicCandles('BTC/USDT:USDT', '15m', undefined, fetchImpl);
    expect(result).toHaveLength(1);
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://api-contract.weex.com/capi/v3/market/klines?symbol=BTCUSDT&interval=15m&limit=100',
      { method: 'GET', signal: undefined, credentials: 'omit', cache: 'no-store' }
    );
  });

  it('fails honestly on an HTTP error instead of inventing candles', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 451, json: async () => [] });
    await expect(fetchWeexPublicCandles('BTCUSDT', '1h', undefined, fetchImpl))
      .rejects.toThrow('WEEX public API: HTTP 451');
  });
});
