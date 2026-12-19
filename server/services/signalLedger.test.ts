import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  INTERVAL_15M_MS,
  LEDGER_DAILY_CAP,
  LEDGER_MAX_STAGES_PER_ID,
  LEDGER_MEMORY_TTL_MS,
  flushSignalLedger,
  getSignalLedgerMemorySizeForTest,
  normalizeLedgerSymbol,
  observeFunnelStage,
  observeSignalSnapshot,
  registerSignalLedgerFunnelHook,
  resetSignalLedgerForTest,
  setSignalLedgerEnabledProvider,
  utcDateString
} from './signalLedger.ts';
import { incFunnel, resetFunnelForTest, setFunnelObserver } from './funnelCounters.ts';
import {
  computeHorizonOutcome,
  resetSignalOutcomeLabelerForTest,
  runSignalOutcomeLabelerOnce
} from './signalOutcomeLabeler.ts';
import {
  buildSignalLedgerReport,
  clusterBootstrapCI95,
  formatSignalLedgerMarkdown,
  loadJoinedLedgerRecords
} from '../../scripts/signalLedgerReport.ts';
import { sanitizeAiSettingsUpdate } from '../routes/settingsRoutes.ts';

function readJsonl(filePath: string): any[] {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf8');
  return raw
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l));
}

describe('Signal Ledger & Outcome Labeler (Round 22)', () => {
  let tempDirs: string[] = [];
  const origEnv = {
    SIGNAL_LEDGER_DIR: process.env.SIGNAL_LEDGER_DIR,
    SIGNAL_LEDGER_DISABLED: process.env.SIGNAL_LEDGER_DISABLED,
    SIGNAL_LABELER_DISABLED: process.env.SIGNAL_LABELER_DISABLED,
    SIGNAL_LEDGER_MIN_SCORE: process.env.SIGNAL_LEDGER_MIN_SCORE
  };

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'signal-ledger-test-'));
    tempDirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    resetSignalLedgerForTest();
    resetSignalOutcomeLabelerForTest();
    resetFunnelForTest();
    setFunnelObserver(null);
    delete process.env.SIGNAL_LEDGER_DIR;
    delete process.env.SIGNAL_LEDGER_DISABLED;
    delete process.env.SIGNAL_LABELER_DISABLED;
    delete process.env.SIGNAL_LEDGER_MIN_SCORE;
  });

  afterEach(async () => {
    await flushSignalLedger();
    resetSignalLedgerForTest();
    resetSignalOutcomeLabelerForTest();
    resetFunnelForTest();
    setFunnelObserver(null);
    vi.useRealTimers();
    vi.restoreAllMocks();

    for (const [k, v] of Object.entries(origEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }

    for (const dir of tempDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
    tempDirs = [];
  });

  it('(а) filters <60/NEUTRAL/fallback, deduplicates per 15m interval and lastUpdated, and enforces 4000 daily cap', async () => {
    const dir = makeTempDir();
    const t0 = Date.UTC(2026, 11, 10, 12, 2, 0);
    const dateStr = utcDateString(t0);

    const snapshot1 = {
      lastUpdated: t0,
      data: [
        { symbol: 'BTCUSDT', rawSymbol: 'BTC/USDT:USDT', signal: 'LONG', side: 'LONG', aiScore: 78, price: 92000, matchedPattern: '1m Spire Climax', marketRegime: 'TREND_UP', dataQuality: 'LIVE', rsi: 42, change24h: 3.1, volume: 12000000 },
        { symbol: 'ETHUSDT', signal: 'SHORT', side: 'SHORT', aiScore: 59, price: 3200, matchedPattern: 'Double Top' },
        { symbol: 'SOLUSDT', signal: 'NEUTRAL', aiScore: 88, price: 180, matchedPattern: 'None' },
        { symbol: 'XRPUSDT', signal: 'LONG', aiScore: 85, price: 2.1, matchedPattern: 'FVG', isFallback: true }
      ]
    };

    observeSignalSnapshot(snapshot1, { dir, now: t0 });
    // Same snapshot.lastUpdated -> skipped immediately
    observeSignalSnapshot(snapshot1, { dir, now: t0 + 1000 });
    // Different lastUpdated within the SAME 15m interval (12:08 UTC) -> still deduplicated
    observeSignalSnapshot(
      {
        lastUpdated: t0 + 6 * 60 * 1000,
        data: [snapshot1.data[0]]
      },
      { dir, now: t0 + 6 * 60 * 1000 }
    );
    // Next 15m interval (12:17 UTC) -> new record written
    observeSignalSnapshot(
      {
        lastUpdated: t0 + 15 * 60 * 1000,
        data: [snapshot1.data[0]]
      },
      { dir, now: t0 + 15 * 60 * 1000 }
    );
    await flushSignalLedger();

    const rows = readJsonl(path.join(dir, `ledger-${dateStr}.jsonl`));
    expect(rows).toHaveLength(2);
    expect(rows[0].sym).toBe('BTCUSDT');
    expect(rows[0].agents).toBeNull();
    expect(rows[1].id).not.toBe(rows[0].id);

    // Daily cap 4000 test in a fresh temp dir
    resetSignalLedgerForTest();
    const capDir = makeTempDir();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const capData = Array.from({ length: LEDGER_DAILY_CAP + 10 }, (_, idx) => ({
      symbol: `COIN${idx}USDT`,
      signal: 'LONG',
      side: 'LONG',
      aiScore: 75,
      price: 10 + idx * 0.01,
      matchedPattern: 'CapTest'
    }));

    observeSignalSnapshot({ lastUpdated: t0, data: capData }, { dir: capDir, now: t0 });
    observeSignalSnapshot(
      {
        lastUpdated: t0 + 1000,
        data: [{ symbol: 'EXTRAUSDT', signal: 'LONG', aiScore: 90, price: 50, matchedPattern: 'CapTest' }]
      },
      { dir: capDir, now: t0 + 1000 }
    );
    await flushSignalLedger();

    const capRows = readJsonl(path.join(capDir, `ledger-${dateStr}.jsonl`));
    expect(capRows).toHaveLength(LEDGER_DAILY_CAP);
    const capLogs = logSpy.mock.calls.filter((c) => c[0] === '[LEDGER] daily cap');
    expect(capLogs).toHaveLength(1);
  });

  it('(б) binds funnel stages via incFunnel with symbol normalization, dedupe, 8-stage cap, and 2h memory prune', async () => {
    const dir = makeTempDir();
    process.env.SIGNAL_LEDGER_DIR = dir;
    registerSignalLedgerFunnelHook();

    const t0 = Math.floor(Date.now() / INTERVAL_15M_MS) * INTERVAL_15M_MS;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(t0 + 5 * 60 * 1000);
    const dateStr = utcDateString(t0);

    expect(normalizeLedgerSymbol('BTC/USDT:USDT')).toBe('BTCUSDT');
    observeSignalSnapshot(
      {
        lastUpdated: t0,
        data: [
          {
            symbol: 'BTC/USDT:USDT',
            signal: 'SHORT',
            aiScore: 81,
            price: 91000,
            matchedPattern: 'SAR Peak Reversal'
          }
        ]
      },
      { dir, now: t0 }
    );

    // Emit duplicate stage+reason plus 9 more unique pairs -> only 8 unique stages saved
    incFunnel('shield_consensus', 'committee_consensus_low', 'BTC/USDT:USDT');
    incFunnel('shield_consensus', 'committee_consensus_low', 'BTC/USDT:USDT');
    for (let i = 1; i <= 9; i++) {
      incFunnel(`filter_${i}`, `reason_${i}`, 'BTC/USDT:USDT');
    }
    await flushSignalLedger();

    const allLines = readJsonl(path.join(dir, `ledger-${dateStr}.jsonl`));
    const sigs = allLines.filter((x) => x.k === 'sig');
    const stages = allLines.filter((x) => x.k === 'stage');

    expect(sigs).toHaveLength(1);
    expect(stages).toHaveLength(LEDGER_MAX_STAGES_PER_ID);
    expect(stages.every((s) => s.id === sigs[0].id)).toBe(true);
    expect(stages[0]).toMatchObject({ k: 'stage', s: 'shield_consensus', r: 'committee_consensus_low' });

    // Memory prune after 2h TTL
    expect(getSignalLedgerMemorySizeForTest()).toBe(1);
    observeFunnelStage('late_stage', 'late_reason', 'BTCUSDT', {
      dir,
      now: t0 + LEDGER_MEMORY_TTL_MS + 1000
    });
    expect(getSignalLedgerMemorySizeForTest()).toBe(0);
  });

  it('(F1) funnel binding test passes at +1h, +3h, and +30d clock shifts from 2026-12-10T14:00:00Z', async () => {
    const baseClock = Date.UTC(2026, 11, 10, 14, 0, 0);
    const offsets = [1 * 3600 * 1000, 3 * 3600 * 1000, 30 * 24 * 3600 * 1000];

    for (const offsetMs of offsets) {
      resetSignalLedgerForTest();
      resetFunnelForTest();
      setFunnelObserver(null);
      const dir = makeTempDir();
      process.env.SIGNAL_LEDGER_DIR = dir;
      registerSignalLedgerFunnelHook();

      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(baseClock + offsetMs);

      const t0 = Math.floor(Date.now() / INTERVAL_15M_MS) * INTERVAL_15M_MS;
      vi.setSystemTime(t0 + 5 * 60 * 1000);
      const dateStr = utcDateString(t0);

      observeSignalSnapshot(
        {
          lastUpdated: t0,
          data: [{ symbol: 'BTC/USDT:USDT', signal: 'SHORT', aiScore: 81, price: 91000, matchedPattern: 'SAR Peak Reversal' }]
        },
        { dir, now: t0 }
      );
      incFunnel('shield_consensus', 'committee_consensus_low', 'BTC/USDT:USDT');
      await flushSignalLedger();

      const lines = readJsonl(path.join(dir, `ledger-${dateStr}.jsonl`));
      const stages = lines.filter((x) => x.k === 'stage');
      expect(stages).toHaveLength(1);
      expect(stages[0]).toMatchObject({ k: 'stage', s: 'shield_consensus', r: 'committee_consensus_low' });
    }
  });

  it('(в) getCacheSignals wrapper returns exact CACHE.signals reference and preserves deep equality', async () => {
    const dir = makeTempDir();
    const t0 = Date.UTC(2026, 11, 10, 15, 0, 0);
    const cacheSignals = {
      lastUpdated: t0,
      data: [
        {
          symbol: 'ETHUSDT',
          rawSymbol: 'ETH/USDT:USDT',
          signal: 'LONG',
          side: 'LONG',
          aiScore: 83,
          price: 3300,
          matchedPattern: 'BOS/ChoCh',
          nestedMeta: { tags: ['A', 'B'] }
        }
      ]
    };
    const deepCloneBefore = structuredClone(cacheSignals);

    // Exact wrapper pattern used in server.ts:1269-1274
    const getCacheSignalsWrapper = () => {
      try {
        observeSignalSnapshot(cacheSignals, { dir, now: t0 });
      } catch {}
      return cacheSignals;
    };

    const returned = getCacheSignalsWrapper();
    await flushSignalLedger();

    expect(returned).toBe(cacheSignals);
    expect(returned).toEqual(deepCloneBefore);
  });

  it('(г) writes nothing when isMainThread is false (worker thread guard)', async () => {
    const dir = makeTempDir();
    const t0 = Date.UTC(2026, 11, 10, 16, 0, 0);

    observeSignalSnapshot(
      {
        lastUpdated: t0,
        data: [{ symbol: 'BTCUSDT', signal: 'LONG', aiScore: 90, price: 90000, matchedPattern: 'WorkerTest' }]
      },
      { dir, now: t0, isMainThread: false }
    );
    observeFunnelStage('opened', 'ok', 'BTCUSDT', { dir, now: t0, isMainThread: false });
    await flushSignalLedger();

    const labelRes = await runSignalOutcomeLabelerOnce({
      dir,
      now: t0 + 25 * 3600 * 1000,
      isMainThread: false,
      exchange: { id: 'weex' }
    });

    expect(labelRes.skipped).toBe(true);
    expect(fs.readdirSync(dir)).toHaveLength(0);
  });

  it('(д) suppresses write/IO errors silently without throwing', async () => {
    const blockerFile = path.join(makeTempDir(), 'not-a-directory');
    fs.writeFileSync(blockerFile, 'file-blocker', 'utf8');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const t0 = Date.UTC(2026, 11, 10, 17, 0, 0);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(t0 + 60 * 1000);

    expect(() =>
      observeSignalSnapshot(
        {
          lastUpdated: t0,
          data: [{ symbol: 'BTCUSDT', signal: 'LONG', aiScore: 80, price: 90000, matchedPattern: 'IOErr' }]
        },
        { dir: blockerFile }
      )
    ).not.toThrow();

    expect(() => observeFunnelStage('opened', 'ok', 'BTCUSDT', { dir: blockerFile })).not.toThrow();
    await flushSignalLedger();
    expect(warnSpy).toHaveBeenCalled();
  });

  it('(е) calculates LONG and SHORT h1/h4/h24 g/mfe/mae accurately and excludes signal candle (openTime <= ts)', async () => {
    const dir = makeTempDir();
    const t0 = Date.UTC(2026, 11, 8, 0, 0, 0);
    const sigTs = t0 + 2 * 60 * 1000; // Inside candle starting at t0 -> t0 candle MUST be excluded!
    const dateStr = utcDateString(sigTs);

    observeSignalSnapshot(
      {
        lastUpdated: sigTs,
        data: [
          { symbol: 'BTCUSDT', signal: 'LONG', side: 'LONG', aiScore: 82, price: 100, matchedPattern: 'LongPat' },
          { symbol: 'ETHUSDT', signal: 'SHORT', side: 'SHORT', aiScore: 82, price: 200, matchedPattern: 'ShortPat' }
        ]
      },
      { dir, now: sigTs }
    );
    await flushSignalLedger();

    // 5m candles from t0 through t0 + 24h + 15m (300 bars)
    const tfMs = 5 * 60 * 1000;
    const makeCandles = (basePx: number) => {
      const bars: any[][] = [];
      for (let i = 0; i < 300; i++) {
        const openTime = t0 + i * tfMs;
        if (i === 0) {
          // Signal-containing candle with extreme spike that MUST NOT be included in metrics!
          bars.push([openTime, basePx, basePx * 3, basePx * 0.2, basePx * 1.5, 1000]);
          continue;
        }
        // Eligible bars start at i = 1 (t0 + 5m)
        // h1 ends around i <= 12 (closeTime = t0 + 65m <= sigTs + 60m => closeTime <= t0 + 62m => i <= 11: t0 + 55m + 5m = t0 + 60m)
        let high = basePx * 1.01;
        let low = basePx * 0.99;
        let close = basePx * 1.005;

        if (i === 5) high = basePx * 1.05; // +5% peak within h1
        if (i === 7) low = basePx * 0.96;  // -4% dip within h1
        if (i === 11) close = basePx * 1.02; // h1 close

        if (i === 25) high = basePx * 1.1;   // +10% peak within h4
        if (i === 47) close = basePx * 1.04; // h4 last eligible bar (t0 + 235m + 5m = t0 + 240m <= sigTs + 240m)

        if (i === 100) low = basePx * 0.9;   // -10% dip within h24
        if (i === 287) close = basePx * 1.08; // h24 last eligible bar (t0 + 1435m + 5m = t0 + 1440m)

        bars.push([openTime, basePx, high, low, close, 100]);
      }
      return bars;
    };

    const res = await runSignalOutcomeLabelerOnce({
      dir,
      now: sigTs + 24 * 3600 * 1000 + 15 * 60 * 1000,
      exchange: { id: 'weex' },
      fetchCandles: async (_ex, symbol) => {
        if (symbol === 'BTC/USDT:USDT') {
          return { ok: true, candles: makeCandles(100), timeframe: '5m', complete: true };
        }
        return { ok: true, candles: makeCandles(200), timeframe: '5m', complete: true };
      }
    });

    expect(res.skipped).toBe(false);
    expect(res.processedSymbols).toBe(2);
    expect(res.outcomesWritten).toBe(2);
    expect(res.completeTrueCount).toBe(2);

    const outs = readJsonl(path.join(dir, `outcomes-${dateStr}.jsonl`));
    expect(outs).toHaveLength(2);
    const btcOut = outs.find((o) => o.id.includes('|BTCUSDT|L|'));
    const ethOut = outs.find((o) => o.id.includes('|ETHUSDT|S|'));

    // Signal candle (i=0, high=3x, low=0.2x) was excluded -> max mfe/mae reflects i>=1 only!
    expect(btcOut.complete).toBe(true);
    expect(btcOut.h1).toEqual({ g: 2, mfe: 5, mae: -4 });
    expect(btcOut.h4).toEqual({ g: 4, mfe: 10, mae: -4 });
    expect(btcOut.h24).toEqual({ g: 8, mfe: 10, mae: -10 });

    // For SHORT ETHUSDT, inverted signs: high=+10% => mae=-10%; low=-10% => mfe=+10%; close=+8% => g=-8%
    expect(ethOut.complete).toBe(true);
    expect(ethOut.h1).toEqual({ g: -2, mfe: 4, mae: -5 });
    expect(ethOut.h4).toEqual({ g: -4, mfe: 4, mae: -10 });
    expect(ethOut.h24).toEqual({ g: -8, mfe: 10, mae: -10 });

    // Direct helper verification
    expect(computeHorizonOutcome({ ts: sigTs, px: 100, side: 'LONG' }, makeCandles(100), tfMs, 1)).toEqual({
      g: 2,
      mfe: 5,
      mae: -4
    });
  });

  it('(ж) writes partial null horizons when candles incomplete, and writes complete:false after 3 failed attempts', async () => {
    const dir = makeTempDir();
    const t0 = Date.UTC(2026, 11, 8, 1, 0, 0);
    const sigTs = t0 + 1000;
    const dateStr = utcDateString(sigTs);

    observeSignalSnapshot(
      {
        lastUpdated: sigTs,
        data: [
          { symbol: 'SOLUSDT', signal: 'LONG', aiScore: 76, price: 150, matchedPattern: 'PartialPat' },
          { symbol: 'XRPUSDT', signal: 'SHORT', aiScore: 77, price: 2.0, matchedPattern: 'RetryPat' }
        ]
      },
      { dir, now: sigTs }
    );
    await flushSignalLedger();

    // Build only 2 hours of 5m candles for SOLUSDT
    const tfMs = 5 * 60 * 1000;
    const shortCandles = Array.from({ length: 24 }, (_, i) => [
      t0 + (i + 1) * tfMs,
      150,
      153,
      148.5,
      151.5,
      100
    ]);

    const runOnce = (failXrp: boolean) =>
      runSignalOutcomeLabelerOnce({
        dir,
        now: sigTs + 24 * 3600 * 1000 + 15 * 60 * 1000,
        exchange: { id: 'weex' },
        fetchCandles: async (_ex, symbol) => {
          if (symbol === 'SOL/USDT:USDT') {
            return { ok: true, candles: shortCandles, timeframe: '5m', complete: true };
          }
          if (failXrp) {
            return { ok: false, reason: 'WEEX_TIMEOUT' };
          }
          return { ok: true, candles: shortCandles, timeframe: '5m', complete: true };
        }
      });

    // Attempt 1: SOL gets partial outcome (h1 valid, h4/h24 null, complete=false); XRP queues retry 1
    const r1 = await runOnce(true);
    expect(r1.outcomesWritten).toBe(1);
    expect(r1.completeFalseCount).toBe(1);
    expect(r1.retriesQueued).toBe(1);

    // Attempt 2: SOL already labeled (deduped), XRP retries (attempt 2 -> still not written)
    const r2 = await runOnce(true);
    expect(r2.outcomesWritten).toBe(0);
    expect(r2.retriesQueued).toBe(1);

    // Attempt 3: XRP hits max attempts (3) -> writes complete:false with reason
    const r3 = await runOnce(true);
    expect(r3.outcomesWritten).toBe(1);
    expect(r3.completeFalseCount).toBe(1);
    expect(r3.retriesQueued).toBe(0);

    const outs = readJsonl(path.join(dir, `outcomes-${dateStr}.jsonl`));
    expect(outs).toHaveLength(2);
    const solOut = outs.find((o) => o.id.includes('|SOLUSDT|'));
    const xrpOut = outs.find((o) => o.id.includes('|XRPUSDT|'));

    expect(solOut.complete).toBe(false);
    expect(solOut.h1).not.toBeNull();
    expect(solOut.h4).toBeNull();
    expect(solOut.h24).toBeNull();

    expect(xrpOut).toMatchObject({
      k: 'out',
      complete: false,
      reason: 'WEEX_TIMEOUT',
      h1: null,
      h4: null,
      h24: null
    });
  });

  it('(з) produces deterministic cluster bootstrap CI, marks nClusters < 30 as "данных мало", and avoids forbidden words', () => {
    const obs = [
      { clusterKey: 'BTCUSDT|2026-12-01', value: 1.2 },
      { clusterKey: 'BTCUSDT|2026-12-02', value: -0.4 },
      { clusterKey: 'ETHUSDT|2026-12-01', value: 0.8 },
      { clusterKey: 'SOLUSDT|2026-12-02', value: 2.1 },
      { clusterKey: 'SOLUSDT|2026-12-02', value: 1.7 }
    ];

    const ci1 = clusterBootstrapCI95(obs, 'FIXED_TEST_SEED', 2000);
    const ci2 = clusterBootstrapCI95(obs, 'FIXED_TEST_SEED', 2000);
    expect(ci1).toEqual(ci2);
    expect(ci1.clusters).toBe(4);
    expect(ci1.lo).toBeLessThanOrEqual(ci1.hi);

    const dir = makeTempDir();
    const day1 = '2026-12-08';
    const ts1 = Date.UTC(2026, 11, 8, 10, 0, 0);
    const sig1 = {
      k: 'sig',
      v: 1,
      id: `${ts1}|BTCUSDT|S|1m Spire Climax`,
      ts: ts1,
      sym: 'BTCUSDT',
      side: 'SHORT',
      pat: '1m Spire Climax',
      score: 75,
      px: 90000,
      reg: 'TREND_DOWN',
      dq: 'LIVE',
      rsi: 72,
      chg: 8,
      vol: 1000000,
      agents: null
    };
    const sig2 = {
      k: 'sig',
      v: 1,
      id: `${ts1}|ETHUSDT|S|1m Spire Climax`,
      ts: ts1,
      sym: 'ETHUSDT',
      side: 'SHORT',
      pat: '1m Spire Climax',
      score: 76,
      px: 3000,
      reg: 'TREND_DOWN',
      dq: 'LIVE',
      rsi: 71,
      chg: 7,
      vol: 900000,
      agents: null
    };

    fs.writeFileSync(
      path.join(dir, `ledger-${day1}.jsonl`),
      [
        JSON.stringify(sig1),
        JSON.stringify({ k: 'stage', id: sig1.id, ts: ts1 + 1000, s: 'shield_consensus', r: 'low_consensus' }),
        JSON.stringify(sig2),
        JSON.stringify({ k: 'stage', id: sig2.id, ts: ts1 + 1000, s: 'opened', r: 'auto_entry_virtual_success' })
      ].join('\n') + '\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, `outcomes-${day1}.jsonl`),
      [
        JSON.stringify({ k: 'out', v: 1, id: sig1.id, tf: '5m', complete: true, h1: { g: 0.5, mfe: 0.9, mae: -0.2 }, h4: { g: 1.5, mfe: 2.0, mae: -0.3 }, h24: { g: 2.0, mfe: 2.5, mae: -0.5 } }),
        JSON.stringify({ k: 'out', v: 1, id: sig2.id, tf: '5m', complete: true, h1: { g: 0.2, mfe: 0.4, mae: -0.1 }, h4: { g: 0.4, mfe: 0.8, mae: -0.2 }, h24: { g: 0.9, mfe: 1.2, mae: -0.4 } })
      ].join('\n') + '\n',
      'utf8'
    );

    const joined = loadJoinedLedgerRecords(dir);
    expect(joined.records).toHaveLength(2);
    expect(joined.outcomesCompleteTrue).toBe(2);

    const summary = buildSignalLedgerReport({ inputDir: dir, nowMs: ts1 + 30 * 3600 * 1000 });
    expect(summary.groups.every((g) => g.insufficientDataAll && g.dataStatusLabel === 'данных мало')).toBe(true);
    expect(summary.filterContributionH4).toHaveLength(1);
    expect(summary.filterContributionH4[0].stage).toBe('shield_consensus');
    expect(summary.filterContributionH4[0].scoreBucket).toBe('70-79');
    expect(summary.filterContributionH4[0].openedCountSameScore).toBe(1);

    const md = formatSignalLedgerMarkdown(summary);
    expect(md).toContain('данных мало');
    expect(md).not.toMatch(/прибыльна|убыточна|стратегия работает/i);
  });

  it('(и) disables ledger & labeler on env flags / settings switches and protects keys from AI optimizer', async () => {
    const dir = makeTempDir();
    const t0 = Date.UTC(2026, 11, 10, 18, 0, 0);
    const snap = {
      lastUpdated: t0,
      data: [{ symbol: 'BTCUSDT', signal: 'LONG', aiScore: 85, price: 90000, matchedPattern: 'SwitchTest' }]
    };

    // Env switch disables ledger
    process.env.SIGNAL_LEDGER_DISABLED = '1';
    observeSignalSnapshot(snap, { dir, now: t0 });
    await flushSignalLedger();
    expect(fs.readdirSync(dir)).toHaveLength(0);
    delete process.env.SIGNAL_LEDGER_DISABLED;

    // Provider switch signalLedgerEnabled: false disables ledger
    setSignalLedgerEnabledProvider(() => false);
    observeSignalSnapshot(snap, { dir, now: t0 });
    await flushSignalLedger();
    expect(fs.readdirSync(dir)).toHaveLength(0);
    setSignalLedgerEnabledProvider(null);

    // Env switch & enabled=false disable labeler
    process.env.SIGNAL_LABELER_DISABLED = '1';
    const lblEnv = await runSignalOutcomeLabelerOnce({
      dir,
      now: t0 + 30 * 3600 * 1000,
      exchange: { id: 'weex' }
    });
    expect(lblEnv.skipped).toBe(true);
    expect(lblEnv.skipReason).toBe('disabled');
    delete process.env.SIGNAL_LABELER_DISABLED;

    const lblSetting = await runSignalOutcomeLabelerOnce({
      dir,
      now: t0 + 30 * 3600 * 1000,
      enabled: false,
      exchange: { id: 'weex' }
    });
    expect(lblSetting.skipped).toBe(true);
    expect(lblSetting.skipReason).toBe('disabled');

    // AI settings guard strips signalLedgerEnabled and signalLabelerEnabled
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sanitized = sanitizeAiSettingsUpdate(
      {
        signalLedgerEnabled: false,
        signalLabelerEnabled: false,
        customFlag: true
      },
      'test-ai'
    );
    expect(sanitized).not.toHaveProperty('signalLedgerEnabled');
    expect(sanitized).not.toHaveProperty('signalLabelerEnabled');
    expect(sanitized.customFlag).toBe(true);
    expect(warnSpy).toHaveBeenCalled();
  });

  it('(F2) does not re-fetch or re-write outcome for a 6-day-old already labeled signal after restart', async () => {
    const dir = makeTempDir();
    const nowMs = Date.UTC(2026, 11, 10, 19, 0, 0);
    const sigTs = nowMs - 6 * 24 * 3600 * 1000; // 6 days old
    const sigDate = utcDateString(sigTs);
    const sigId = `${Math.floor(sigTs / INTERVAL_15M_MS) * INTERVAL_15M_MS}|BTCUSDT|S|OldPattern`;

    fs.writeFileSync(
      path.join(dir, `ledger-${sigDate}.jsonl`),
      JSON.stringify({
        k: 'sig',
        v: 1,
        id: sigId,
        ts: sigTs,
        sym: 'BTCUSDT',
        side: 'SHORT',
        pat: 'OldPattern',
        score: 82,
        px: 90000,
        reg: 'TREND_DOWN',
        dq: 'LIVE',
        rsi: 70,
        chg: 5,
        vol: 1000000,
        agents: null
      }) + '\n',
      'utf8'
    );

    const outPath = path.join(dir, `outcomes-${sigDate}.jsonl`);
    const existingOutcomeLine = JSON.stringify({
      k: 'out',
      v: 1,
      id: sigId,
      tf: '5m',
      complete: true,
      h1: { g: 0.5, mfe: 1.0, mae: -0.2 },
      h4: { g: 1.1, mfe: 1.5, mae: -0.3 },
      h24: { g: 2.0, mfe: 2.5, mae: -0.4 }
    });
    fs.writeFileSync(outPath, existingOutcomeLine + '\n', 'utf8');

    // Simulate process restart
    resetSignalOutcomeLabelerForTest();

    const fetchCandles = vi.fn(async () => ({
      ok: true,
      candles: [],
      timeframe: '5m',
      complete: true
    }));

    const res = await runSignalOutcomeLabelerOnce({
      dir,
      now: nowMs,
      exchange: { id: 'weex' },
      fetchCandles
    });

    expect(fetchCandles).toHaveBeenCalledTimes(0);
    expect(res.outcomesWritten).toBe(0);
    expect(readJsonl(outPath)).toHaveLength(1);
  });

  it('(F3) skips reading ledger files older than LABELER_MAX_AGE_DAYS (10 days)', async () => {
    const dir = makeTempDir();
    const nowMs = Date.UTC(2026, 11, 10, 19, 0, 0);
    const oldTs = nowMs - 30 * 24 * 3600 * 1000; // 30 days ago
    const recentTs = nowMs - 2 * 24 * 3600 * 1000; // 2 days ago
    const oldDate = utcDateString(oldTs);
    const recentDate = utcDateString(recentTs);

    const oldFile = path.join(dir, `ledger-${oldDate}.jsonl`);
    const recentFile = path.join(dir, `ledger-${recentDate}.jsonl`);

    fs.writeFileSync(
      oldFile,
      JSON.stringify({
        k: 'sig',
        v: 1,
        id: `${oldTs}|OLDUSDT|L|AncientPat`,
        ts: oldTs,
        sym: 'OLDUSDT',
        side: 'LONG',
        pat: 'AncientPat',
        score: 85,
        px: 100,
        reg: null,
        dq: null,
        rsi: null,
        chg: null,
        vol: null,
        agents: null
      }) + '\n',
      'utf8'
    );
    fs.writeFileSync(
      recentFile,
      JSON.stringify({
        k: 'sig',
        v: 1,
        id: `${recentTs}|NEWUSDT|L|FreshPat`,
        ts: recentTs,
        sym: 'NEWUSDT',
        side: 'LONG',
        pat: 'FreshPat',
        score: 85,
        px: 100,
        reg: null,
        dq: null,
        rsi: null,
        chg: null,
        vol: null,
        agents: null
      }) + '\n',
      'utf8'
    );

    const readSpy = vi.spyOn(fs, 'readFileSync');
    const fetchedSymbols: string[] = [];

    await runSignalOutcomeLabelerOnce({
      dir,
      now: nowMs,
      exchange: { id: 'weex' },
      fetchCandles: async (_ex, sym) => {
        fetchedSymbols.push(sym);
        return { ok: false, reason: 'TEST_NO_DATA' };
      }
    });

    const readPaths = readSpy.mock.calls.map((c) => String(c[0]));
    expect(readPaths).not.toContain(oldFile);
    expect(readPaths).toContain(recentFile);
    expect(fetchedSymbols).toEqual(['NEW/USDT:USDT']);
  });
});
