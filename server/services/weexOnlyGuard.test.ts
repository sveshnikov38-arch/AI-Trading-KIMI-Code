import fs from 'fs';
import http from 'http';
import path from 'path';
import express from 'express';
import { describe, it, expect } from 'vitest';
import { MarketDataHubService } from './marketDataHubService.ts';
import { createMarketRouter } from '../routes/marketRoutes.ts';
import { calendarDayClusterBootstrapCI95 } from '../../scripts/runEdgeSearchM2.ts';

const ROOT_DIR = path.resolve(process.cwd());

interface AllowlistEntry {
  file: string;
  line?: number;
  reason: string;
}

// Explicit allowlist ONLY for justified historical/non-runtime references if any exist.
// After Section 2.4 updates scripts/runEdgeSearchM2.ts, foreign exchange references here must be zero.
const ALLOWLIST: AllowlistEntry[] = [
  { file: 'scripts/backtestPatterns.ts', line: 301, reason: 'Log/source description string referring to weex.fetchTickers()' }
];

function collectNonTestTsFiles(dirOrFile: string, out: string[]) {
  if (!fs.existsSync(dirOrFile)) return;
  const stat = fs.statSync(dirOrFile);
  if (stat.isFile()) {
    if ((dirOrFile.endsWith('.ts') || dirOrFile.endsWith('.tsx')) && !dirOrFile.endsWith('.test.ts') && !dirOrFile.endsWith('.test.tsx')) {
      out.push(dirOrFile);
    }
    return;
  }
  const entries = fs.readdirSync(dirOrFile, { withFileTypes: true });
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name === 'dist' || e.name === 'build' || e.name.startsWith('.')) continue;
    collectNonTestTsFiles(path.join(dirOrFile, e.name), out);
  }
}

describe('WEEX-Only Guard & Runtime Exchange Checks', () => {
  it('scans all non-test TS/TSX files across server.ts, server/, src/, scripts/ for non-WEEX exchange bindings', () => {
    const targets = [
      path.join(ROOT_DIR, 'server.ts'),
      path.join(ROOT_DIR, 'server'),
      path.join(ROOT_DIR, 'src'),
      path.join(ROOT_DIR, 'scripts')
    ];
    const files: string[] = [];
    for (const t of targets) collectNonTestTsFiles(t, files);
    expect(files.length).toBeGreaterThan(20);

    const patterns: { name: string; regex: RegExp }[] = [
      {
        name: 'dynamic ccxt lookup',
        regex: /(?:\(\s*\bccxt(?:\.pro)?\s+as\s+any\s*\)|\bccxt(?:\.pro)?)\s*\[/i
      },
      {
        name: 'non-weex ccxt client property',
        regex: /\bccxt\.(?!weex\b|Exchange\b|pro\b|exchanges\b|version\b)[a-zA-Z0-9_]+/i
      },
      {
        name: 'foreign exchange identifier or domain',
        regex: /\b(?:binanceusdm|binance|bybit|okx|gateio|kucoin|bitget|htx|huobi|kraken|bitfinex|bingx|mexc|coinbase)\b/i
      }
    ];

    const violations: string[] = [];
    for (const absPath of files) {
      const relPath = path.relative(ROOT_DIR, absPath).replace(/\\/g, '/');
      if (ALLOWLIST.some((a) => a.file === relPath && a.line === undefined)) continue;
      const lines = fs.readFileSync(absPath, 'utf8').split(/\r?\n/);
      lines.forEach((line, idx) => {
        const lineNo = idx + 1;
        if (ALLOWLIST.some((a) => a.file === relPath && a.line === lineNo)) return;
        for (const p of patterns) {
          if (p.regex.test(line)) {
            violations.push(`${relPath}:${lineNo} [${p.name}]: ${line.trim().slice(0, 140)}`);
          }
        }
      });
    }

    expect(violations).toEqual([]);
  });

  it('initializes MarketDataHubService with ONLY weex ccxt adapter', () => {
    const hub = new MarketDataHubService({
      getGlobalCcxtTickers: () => ({}),
      getWsTickers: () => ({ Weex: {} }),
      getApiHealth: () => ({}),
      getGlobalLiquidations: () => ({}),
      getGlobalWhales: () => ({}),
      getGlobalPumps: () => new Set<string>(),
      getGlobalCvd: () => ({}),
      getCacheSignals: () => ({}),
      getVirtualTrades: () => [],
      updateSignalsCache: () => {},
      updateTrueOHLCV: () => {},
      updateLocalCandlesForSymbol: () => {},
      emitPriceUpdate: () => {},
      logStructured: () => {}
    });

    expect(Object.keys(hub.getCcxtExchanges())).toEqual(['weex']);
    expect(hub.getExchangeInstance('weex')).toBeDefined();
    expect(hub.getExchangeInstance('okx')).toBeNull();
    expect(hub.getExchangeInstance('binance')).toBeNull();
  });

  it('enforces WEEX-only and 404 for foreign exchanges on /api/market/* and /api/ticker', async () => {
    const fakeOhlcv = Array.from({ length: 30 }, (_, i) => [
      1700000000000 + i * 900_000,
      90000 + i,
      90100 + i,
      89900 + i,
      90050 + i,
      100
    ]);
    const mockWeex = {
      markets: { 'BTC/USDT:USDT': { symbol: 'BTC/USDT:USDT' } },
      fetchOHLCV: async () => fakeOhlcv
    };

    const app = express();
    app.use(
      '/api',
      createMarketRouter({
        getSignalsCache: () => ({}),
        getMarketPulse: () => ({}),
        getSocialSentiment: () => ({}),
        getIsCircuitBreakerActive: () => false,
        getLastBtcShockTime: () => 0,
        getFundingRates: () => ({}),
        getGlobalCcxtTickers: () => ({
          weex: {
            'BTC/USDT:USDT': { last: 91234, quoteVolume: 5000000, percentage: 1.5 }
          }
        }),
        getWsTickers: () => ({}),
        getCcxtExchanges: () => ({ weex: mockWeex }),
        getOhlcvCache: () => ({}),
        getGlobalSettings: () => ({ exchangeApiConfig: { exchange: 'weex' } }),
        getRestBlockedExchanges: () => new Set<string>()
      })
    );

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as any;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const allRes = await fetch(`${baseUrl}/api/market/all-tickers`);
      expect(allRes.status).toBe(200);
      const allJson: any = await allRes.json();
      expect(Object.keys(allJson.exchanges)).toEqual(['weex']);

      const foreignInd = await fetch(`${baseUrl}/api/market/indicator-summary?symbol=BTCUSDT&exchange=binance`);
      expect(foreignInd.status).toBe(404);

      const unknownInd = await fetch(`${baseUrl}/api/market/indicator-summary?symbol=BTCUSDT&exchange=okx`);
      expect(unknownInd.status).toBe(404);

      const weexInd = await fetch(`${baseUrl}/api/market/indicator-summary?symbol=BTCUSDT&exchange=weex`);
      expect(weexInd.status).toBe(200);
      const weexIndJson: any = await weexInd.json();
      expect(weexIndJson.success).toBe(true);
      expect(weexIndJson.symbol).toBe('BTC/USDT:USDT');

      const foreignTick = await fetch(`${baseUrl}/api/ticker?symbol=BTCUSDT&exchange=binance`);
      expect(foreignTick.status).toBe(404);

      const weexTick = await fetch(`${baseUrl}/api/ticker?symbol=BTCUSDT&exchange=weex`);
      expect(weexTick.status).toBe(200);
      const weexTickJson: any = await weexTick.json();
      expect(weexTickJson.price).toBe(91234);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('computes Criterion 1b calendar-day UTC cluster bootstrap (2000 deterministic weighted resamples)', () => {
    const dayMs = 24 * 60 * 60 * 1000;
    const baseDay = Date.UTC(2026, 9, 1, 12, 0, 0);
    const trades: Array<{ entryTime: number; netReturnPct: number }> = [];
    for (let d = 0; d < 20; d++) {
      // Weight differences across days: 1 vs 4 trades per day
      const nTrades = d % 2 === 0 ? 4 : 1;
      for (let k = 0; k < nTrades; k++) {
        trades.push({ entryTime: baseDay + d * dayMs + k * 60_000, netReturnPct: d % 4 === 0 ? 0.1 : 0.6 });
      }
    }
    const r1 = calendarDayClusterBootstrapCI95(trades, 'test-seed-1b', 2000);
    const r2 = calendarDayClusterBootstrapCI95(trades, 'test-seed-1b', 2000);
    expect(r1).toEqual(r2);
    expect(r1.days).toBe(20);
    expect(r1.lo).toBeGreaterThan(0);
    expect(r1.hi).toBeGreaterThan(r1.lo);
  });
});
