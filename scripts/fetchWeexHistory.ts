import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { pathToFileURL } from 'url';
import { fetchWeexTickersDirect } from '../server/services/directExchangeFetchers.ts';
import { isTraditionalEquitySymbol } from '../server/services/marketSignalScanner.ts';

export const FIXED_20_COINS = [
  'BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'BNB', 'ADA', 'AVAX', 'LINK', 'LTC',
  'BCH', 'DOT', 'UNI', 'NEAR', 'APT', 'ARB', 'OP', 'SUI', 'ATOM', 'ETC'
];

const OUT_DIR = path.resolve(process.cwd(), 'data', 'weex_history');
const MANIFEST_PATH = path.join(OUT_DIR, 'manifest.json');
const MANIFEST_META_PATH = path.join(OUT_DIR, 'manifest.meta.json');
const PROBE_PATH = path.resolve(process.cwd(), 'reports', 'weex_history_probe.json');
const BASE_V3 = 'https://api-contract.weex.com';
const MS_15M = 15 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_HISTORY_DAYS = 90;
const MIN_INTERVAL_MS = 350;
const MIN_REMAINING_WEIGHT_10S = 250;
const MAX_BACKOFF_MS = 5 * 60 * 1000; // 5 minutes max backoff on 429
const MAX_CONSECUTIVE_ERRORS = 6;
const CHECKPOINT_EVERY_COINS = 3;

// Fixed canonical anchor matching Round 16/17 180d window when manifest is missing
const DEFAULT_WINDOW_DAYS = 180;
const DEFAULT_WINDOW_END_TS = 1796143500000;
const DEFAULT_WINDOW_START_TS = DEFAULT_WINDOW_END_TS - DEFAULT_WINDOW_DAYS * DAY_MS;

export type BarTuple = [number, number, number, number, number, number];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function sha256Buffer(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256File(filePath: string): string {
  return sha256Buffer(fs.readFileSync(filePath));
}

function baseCoinFromUnified(sym: string): string {
  return String(sym || '')
    .replace(/\/USDT:USDT$/i, '')
    .replace(/\/USDT$/i, '')
    .replace(/^cmt_/i, '')
    .replace(/usdt$/i, '')
    .toUpperCase();
}

function utcMonthKey(ts: number): string {
  return new Date(ts).toISOString().slice(0, 7);
}

export interface GapInfo {
  fromTs: number;
  toTs: number;
  missingCount: number;
}

export interface ManifestMonthlyFile {
  month: string;
  file: string;
  lines: number;
  bars: number;
  sha256: string;
}

export interface ManifestCoinEntry {
  coin: string;
  weexSymbol: string;
  universes: Array<'Fixed-20' | 'WEEX-Top30'>;
  historyDays: number;
  eligible: boolean;
  firstTs: number;
  lastTs: number;
  firstIso: string;
  lastIso: string;
  barCount: number;
  expectedBars: number;
  missingBars: number;
  gaps: GapInfo[];
  files: ManifestMonthlyFile[];
}

export interface ExcludedCoinEntry {
  coin: string;
  weexSymbol: string;
  universes: Array<'Fixed-20' | 'WEEX-Top30'>;
  reason: 'HISTORY_LT_90_DAYS' | 'NO_BARS_IN_WINDOW';
  historyDays: number;
  barCount: number;
  firstIso: string | null;
  lastIso: string | null;
}

export interface WeexHistoryManifest {
  source: 'weex';
  endpoint: string;
  timeframe: '15m';
  windowDays: number;
  windowStartTs: number;
  windowEndTs: number;
  windowStartIso: string;
  windowEndIso: string;
  minHistoryDays: number;
  rateLimitPolicy: {
    weightHeader: 'x-remaining-weight-10s';
    minRemainingWeight10s: number;
    minIntervalMs: number;
    probeWeightPerCall: number;
    probe10sBudget: number;
    maxBackoffMs: number;
    reason: string;
  };
  forwardSelectionBiasNote: string;
  ambiguous15mBarPolicy: {
    mode: 'SL_FIRST_CONSERVATIVE';
    reason: string;
  };
  fixed20Requested: string[];
  top30Selected: string[];
  excludedCoins: ExcludedCoinEntry[];
  coins: Record<string, ManifestCoinEntry>;
}

export interface WeexHistoryManifestMeta {
  source: 'weex';
  generatedAt: string;
  updatedAt: string;
  status: 'IN_PROGRESS' | 'FIXED20_COMPLETE' | 'ALL_COMPLETE';
  progress: {
    fixed20Done: number;
    fixed20Total: number;
    top30Done: number;
    top30Total: number;
    excludedCount: number;
  };
  downloadStats: {
    totalRequests: number;
    weightWaits: number;
    rateLimit429Hits: number;
    lastRemainingWeight10s: number | null;
    elapsedSec: number;
    requestsPerSec: number;
  };
  symbolByCoin: Record<string, string>;
  downloadedAtByCoin: Record<string, string>;
}

function getArgVal(prefix: string): string | undefined {
  const hit = process.argv.find((a) => a.startsWith(prefix + '='));
  return hit ? hit.slice(prefix.length + 1) : undefined;
}

async function resolveUniverse(): Promise<{
  fixed20Map: Map<string, string>;
  top30List: Array<{ coin: string; weexSymbol: string; quoteVolume: number }>;
}> {
  const tickers = await fetchWeexTickersDirect();
  const availableByCoin = new Map<string, { weexSymbol: string; quoteVolume: number }>();

  for (const [unifiedSym, t] of Object.entries(tickers)) {
    if (isTraditionalEquitySymbol(unifiedSym)) continue;
    const coin = baseCoinFromUnified(unifiedSym);
    if (!coin || ['USDC', 'FDUSD', 'USDE', 'DAI', 'TEST'].includes(coin)) continue;
    const rawSym = String(t?.info?.symbol || `${coin}USDT`).toUpperCase();
    const vol = Number(t?.quoteVolume || 0);
    const prev = availableByCoin.get(coin);
    if (!prev || vol > prev.quoteVolume) {
      availableByCoin.set(coin, { weexSymbol: rawSym, quoteVolume: Number.isFinite(vol) ? vol : 0 });
    }
  }

  const fixed20Map = new Map<string, string>();
  for (const coin of FIXED_20_COINS) {
    const found = availableByCoin.get(coin) || availableByCoin.get(`1000${coin}`);
    fixed20Map.set(coin, found ? found.weexSymbol : `${coin}USDT`);
  }

  const top30List = Array.from(availableByCoin.entries())
    .map(([coin, info]) => ({ coin, ...info }))
    .filter((r) => r.quoteVolume > 0)
    .sort((a, b) => b.quoteVolume - a.quoteVolume)
    .slice(0, 30);

  return { fixed20Map, top30List };
}

let lastHttpAt = 0;
let lastRemainingWeight10s: number | null = null;
let lastWeightObservedAt = 0;
let totalHttpRequests = 0;
let totalWeightWaits = 0;
let totalRateLimit429Hits = 0;

async function fetchWeexHistoryPage(
  weexSymbol: string,
  startTime: number,
  endTime: number,
  minIntervalMs: number
): Promise<{ bars: BarTuple[]; remainingWeight10s: number | null }> {
  let attempt = 0;
  while (true) {
    attempt++;

    // Adaptive 10s weight headroom guard: reserve >= 250 / 500 weight for live scanner
    if (lastRemainingWeight10s !== null && lastRemainingWeight10s < MIN_REMAINING_WEIGHT_10S) {
      const sinceObserved = Date.now() - lastWeightObservedAt;
      const waitMs = Math.max(500, 10_200 - sinceObserved);
      totalWeightWaits++;
      console.log(
        `[WEEX FETCH] x-remaining-weight-10s=${lastRemainingWeight10s} (<${MIN_REMAINING_WEIGHT_10S}), waiting ${waitMs}ms for next 10s window...`
      );
      await sleep(waitMs);
      lastRemainingWeight10s = null;
    }

    const elapsed = Date.now() - lastHttpAt;
    if (lastHttpAt > 0 && elapsed < minIntervalMs) {
      await sleep(minIntervalMs - elapsed);
    }

    const url =
      `${BASE_V3}/capi/v3/market/historyKlines` +
      `?symbol=${encodeURIComponent(weexSymbol)}&interval=15m&startTime=${startTime}&endTime=${endTime}&limit=100`;

    lastHttpAt = Date.now();
    totalHttpRequests++;
    try {
      const resp = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; WeexHistoryFetcher/2.0)' },
        signal: AbortSignal.timeout(15000)
      });
      const remHeader = resp.headers.get('x-remaining-weight-10s');
      const remainingWeight10s = remHeader !== null && remHeader !== '' ? Number(remHeader) : null;
      if (remainingWeight10s !== null && Number.isFinite(remainingWeight10s)) {
        lastRemainingWeight10s = remainingWeight10s;
        lastWeightObservedAt = Date.now();
      }

      const bodyText = await resp.text();
      let json: any = null;
      try {
        json = JSON.parse(bodyText);
      } catch {}

      const isRateLimited = resp.status === 429 || (json && Number(json.code) === -1003);
      if (isRateLimited) {
        totalRateLimit429Hits++;
        if (attempt >= MAX_CONSECUTIVE_ERRORS) {
          throw new Error(`Sustained rate limit on ${weexSymbol}: HTTP ${resp.status} ${bodyText.slice(0, 200)}`);
        }
        const backoffMs = Math.min(MAX_BACKOFF_MS, 10_000 * Math.pow(3, attempt - 1));
        console.warn(`[WEEX FETCH] Rate limit (${resp.status}) on ${weexSymbol}; backing off ${(backoffMs / 1000).toFixed(0)}s (attempt ${attempt})...`);
        await sleep(backoffMs);
        lastRemainingWeight10s = null;
        continue;
      }

      if (!resp.ok) {
        if (resp.status >= 500 && attempt < 4) {
          await sleep(Math.min(MAX_BACKOFF_MS, 3000 * attempt));
          continue;
        }
        throw new Error(`HTTP ${resp.status} on ${weexSymbol}: ${bodyText.slice(0, 240)}`);
      }

      if (!Array.isArray(json)) {
        if (json && typeof json.code === 'number') {
          throw new Error(`WEEX API error ${json.code} on ${weexSymbol}: ${json.msg || bodyText.slice(0, 200)}`);
        }
        return { bars: [], remainingWeight10s };
      }

      const bars: BarTuple[] = [];
      for (const row of json) {
        const ts = Number(row[0]);
        const o = Number(row[1]);
        const h = Number(row[2]);
        const l = Number(row[3]);
        const c = Number(row[4]);
        const v = Number(row[5] || 0);
        if (Number.isFinite(ts) && o > 0 && h > 0 && l > 0 && c > 0) {
          bars.push([ts, o, h, l, c, Number.isFinite(v) ? v : 0]);
        }
      }
      return { bars, remainingWeight10s };
    } catch (err: any) {
      if (attempt >= 4) throw err;
      const retryMs = Math.min(MAX_BACKOFF_MS, 2000 * Math.pow(2, attempt - 1));
      console.warn(`[WEEX FETCH] Transient error on ${weexSymbol} (${err?.message || err}); retrying in ${(retryMs / 1000).toFixed(1)}s...`);
      await sleep(retryMs);
    }
  }
}

function analyzeBars(bars: BarTuple[], windowStartTs: number, windowEndTs: number): {
  firstTs: number;
  lastTs: number;
  historyDays: number;
  expectedBars: number;
  missingBars: number;
  gaps: GapInfo[];
} {
  if (bars.length === 0) {
    const expectedBars = Math.max(0, Math.floor((windowEndTs - windowStartTs) / MS_15M) + 1);
    return { firstTs: 0, lastTs: 0, historyDays: 0, expectedBars, missingBars: expectedBars, gaps: [] };
  }
  const firstTs = bars[0][0];
  const lastTs = bars[bars.length - 1][0];
  const historyDays = Number(((lastTs - firstTs) / DAY_MS).toFixed(2));
  const expectedBars = Math.max(1, Math.floor((lastTs - firstTs) / MS_15M) + 1);
  const gaps: GapInfo[] = [];
  let missingBars = 0;

  for (let i = 1; i < bars.length; i++) {
    const diff = bars[i][0] - bars[i - 1][0];
    if (diff > MS_15M) {
      const miss = Math.round(diff / MS_15M) - 1;
      if (miss > 0) {
        missingBars += miss;
        gaps.push({
          fromTs: bars[i - 1][0] + MS_15M,
          toTs: bars[i][0] - MS_15M,
          missingCount: miss
        });
      }
    }
  }

  return { firstTs, lastTs, historyDays, expectedBars, missingBars, gaps };
}

export function parseMonthlyCsvBars(filePath: string): { bars: BarTuple[]; lines: number; sha256: string } {
  const rawBuf = fs.readFileSync(filePath);
  const sha256 = sha256Buffer(rawBuf);
  const lines = rawBuf.toString('utf8').split(/\r?\n/).filter((l) => l.trim().length > 0);
  const bars: BarTuple[] = [];
  for (let i = 1; i < lines.length; i++) {
    const parts = lines[i].split(',');
    if (parts.length < 6) continue;
    const ts = Number(parts[0]);
    const o = Number(parts[1]);
    const h = Number(parts[2]);
    const l = Number(parts[3]);
    const c = Number(parts[4]);
    const v = Number(parts[5]);
    if (Number.isFinite(ts) && o > 0 && h > 0 && l > 0 && c > 0) {
      bars.push([ts, o, h, l, c, Number.isFinite(v) ? v : 0]);
    }
  }
  bars.sort((a, b) => a[0] - b[0]);
  return { bars, lines: lines.length, sha256 };
}

function writeCoinMonthlyCsvs(coin: string, sortedBars: BarTuple[]): ManifestMonthlyFile[] {
  const coinDir = path.join(OUT_DIR, coin);
  fs.mkdirSync(coinDir, { recursive: true });

  // Group strictly by UTC month ascending
  const byMonth = new Map<string, BarTuple[]>();
  for (const bar of sortedBars) {
    const m = utcMonthKey(bar[0]);
    const arr = byMonth.get(m);
    if (arr) arr.push(bar);
    else byMonth.set(m, [bar]);
  }

  const expectedMonthFiles = new Set<string>();
  const fileEntries: ManifestMonthlyFile[] = [];

  for (const month of Array.from(byMonth.keys()).sort()) {
    const monthBars = byMonth.get(month)!.sort((a, b) => a[0] - b[0]);
    const csvName = `${month}.csv`;
    expectedMonthFiles.add(csvName);
    const relFile = `${coin}/${csvName}`;
    const absFile = path.join(coinDir, csvName);

    const outLines = ['ts,open,high,low,close,volume'];
    for (const [ts, o, h, l, c, v] of monthBars) {
      outLines.push(`${ts},${o},${h},${l},${c},${v}`);
    }
    const content = outLines.join('\n') + '\n';
    fs.writeFileSync(absFile, content, 'utf8');
    fileEntries.push({
      month,
      file: relFile,
      lines: outLines.length,
      bars: monthBars.length,
      sha256: sha256Buffer(content)
    });
  }

  // Remove any stale monthly CSVs for this coin that are not in the freshly written set
  for (const existing of fs.readdirSync(coinDir)) {
    if (/^\d{4}-\d{2}\.csv$/.test(existing) && !expectedMonthFiles.has(existing)) {
      fs.unlinkSync(path.join(coinDir, existing));
    }
  }

  return fileEntries;
}

function readProbeBtc1mDays(): number {
  try {
    if (fs.existsSync(PROBE_PATH)) {
      const probe = JSON.parse(fs.readFileSync(PROBE_PATH, 'utf8'));
      return Number(probe?.depthByTimeframe?.BTCUSDT?.['1m']?.maxReachableDays || 997);
    }
  } catch {}
  return 997;
}

function canonicalCoinSort(coins: string[], fixed20: string[], top30: string[]): string[] {
  const rank = new Map<string, number>();
  let idx = 0;
  for (const c of fixed20) {
    if (!rank.has(c)) rank.set(c, idx++);
  }
  for (const c of top30) {
    if (!rank.has(c)) rank.set(c, idx++);
  }
  return [...coins].sort((a, b) => {
    const ra = rank.has(a) ? rank.get(a)! : Number.MAX_SAFE_INTEGER;
    const rb = rank.has(b) ? rank.get(b)! : Number.MAX_SAFE_INTEGER;
    if (ra !== rb) return ra - rb;
    return a.localeCompare(b);
  });
}

function canonicalUniverses(coin: string, fixed20: string[], top30: string[]): Array<'Fixed-20' | 'WEEX-Top30'> {
  const out: Array<'Fixed-20' | 'WEEX-Top30'> = [];
  if (fixed20.includes(coin)) out.push('Fixed-20');
  if (top30.includes(coin)) out.push('WEEX-Top30');
  return out;
}

export interface RebuildContext {
  windowDays?: number;
  windowStartTs?: number;
  windowEndTs?: number;
  top30Selected?: string[];
  symbolByCoin?: Record<string, string>;
  noBarsCoins?: string[];
}

/**
 * Purely deterministic rebuild of data/weex_history/manifest.json from disk files.
 * Contains ZERO timestamps; running twice sequentially produces byte-for-byte identical output.
 */
export function rebuildManifestFromDisk(ctx: RebuildContext = {}): { manifest: WeexHistoryManifest; sha256: string } {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  let existingManifest: Partial<WeexHistoryManifest> = {};
  if (fs.existsSync(MANIFEST_PATH)) {
    try {
      existingManifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
    } catch {}
  }

  let existingMeta: Partial<WeexHistoryManifestMeta> = {};
  if (fs.existsSync(MANIFEST_META_PATH)) {
    try {
      existingMeta = JSON.parse(fs.readFileSync(MANIFEST_META_PATH, 'utf8'));
    } catch {}
  }

  const windowDays = Number(ctx.windowDays ?? existingManifest.windowDays ?? DEFAULT_WINDOW_DAYS);
  const windowStartTs = Number(ctx.windowStartTs ?? existingManifest.windowStartTs ?? DEFAULT_WINDOW_START_TS);
  const windowEndTs = Number(ctx.windowEndTs ?? existingManifest.windowEndTs ?? DEFAULT_WINDOW_END_TS);
  const fixed20Requested = [...FIXED_20_COINS];
  const top30Selected = Array.isArray(ctx.top30Selected) && ctx.top30Selected.length > 0
    ? [...ctx.top30Selected]
    : Array.isArray(existingManifest.top30Selected)
      ? [...existingManifest.top30Selected]
      : [];

  const symbolLookup: Record<string, string> = {};
  if (existingManifest.coins) {
    for (const [c, entry] of Object.entries(existingManifest.coins)) {
      if (entry?.weexSymbol) symbolLookup[c] = entry.weexSymbol;
    }
  }
  if (Array.isArray(existingManifest.excludedCoins)) {
    for (const ex of existingManifest.excludedCoins) {
      if (ex?.coin && ex?.weexSymbol) symbolLookup[ex.coin] = ex.weexSymbol;
    }
  }
  if (existingMeta.symbolByCoin) {
    for (const [c, sym] of Object.entries(existingMeta.symbolByCoin)) {
      if (sym) symbolLookup[c] = sym;
    }
  }
  if (ctx.symbolByCoin) {
    for (const [c, sym] of Object.entries(ctx.symbolByCoin)) {
      if (sym) symbolLookup[c] = sym;
    }
  }

  // Scan disk directories strictly under OUT_DIR
  const dirEntries = fs.readdirSync(OUT_DIR, { withFileTypes: true });
  const diskCoins: string[] = [];
  for (const d of dirEntries) {
    if (!d.isDirectory()) continue;
    const coinDir = path.join(OUT_DIR, d.name);
    const hasCsv = fs.readdirSync(coinDir).some((f) => /^\d{4}-\d{2}\.csv$/.test(f));
    if (hasCsv) diskCoins.push(d.name);
  }

  const sortedDiskCoins = canonicalCoinSort(diskCoins, fixed20Requested, top30Selected);
  const coinsMap: Record<string, ManifestCoinEntry> = {};
  const excludedMap = new Map<string, ExcludedCoinEntry>();

  for (const coin of sortedDiskCoins) {
    const coinDir = path.join(OUT_DIR, coin);
    const monthFiles = fs.readdirSync(coinDir)
      .filter((f) => /^\d{4}-\d{2}\.csv$/.test(f))
      .sort();

    const filesList: ManifestMonthlyFile[] = [];
    const dedup = new Map<number, BarTuple>();

    for (const fName of monthFiles) {
      const absPath = path.join(coinDir, fName);
      const parsed = parseMonthlyCsvBars(absPath);
      const month = fName.replace(/\.csv$/, '');
      filesList.push({
        month,
        file: `${coin}/${fName}`,
        lines: parsed.lines,
        bars: parsed.bars.length,
        sha256: parsed.sha256
      });
      for (const b of parsed.bars) {
        dedup.set(b[0], b);
      }
    }

    const allBars = Array.from(dedup.values()).sort((a, b) => a[0] - b[0]);
    const stats = analyzeBars(allBars, windowStartTs, windowEndTs);
    const universes = canonicalUniverses(coin, fixed20Requested, top30Selected);
    const weexSymbol = symbolLookup[coin] || `${coin}USDT`;
    const eligible = stats.historyDays >= MIN_HISTORY_DAYS;

    coinsMap[coin] = {
      coin,
      weexSymbol,
      universes,
      historyDays: stats.historyDays,
      eligible,
      firstTs: stats.firstTs,
      lastTs: stats.lastTs,
      firstIso: stats.firstTs > 0 ? new Date(stats.firstTs).toISOString() : '',
      lastIso: stats.lastTs > 0 ? new Date(stats.lastTs).toISOString() : '',
      barCount: allBars.length,
      expectedBars: stats.expectedBars,
      missingBars: stats.missingBars,
      gaps: stats.gaps,
      files: filesList
    };

    if (!eligible) {
      excludedMap.set(coin, {
        coin,
        weexSymbol,
        universes,
        reason: 'HISTORY_LT_90_DAYS',
        historyDays: stats.historyDays,
        barCount: allBars.length,
        firstIso: stats.firstTs > 0 ? new Date(stats.firstTs).toISOString() : null,
        lastIso: stats.lastTs > 0 ? new Date(stats.lastTs).toISOString() : null
      });
    }
  }

  // Also preserve explicit NO_BARS_IN_WINDOW exclusions passed in context or previously recorded
  const prevNoBars = Array.isArray(existingManifest.excludedCoins)
    ? existingManifest.excludedCoins.filter((e) => e.reason === 'NO_BARS_IN_WINDOW').map((e) => e.coin)
    : [];
  const noBarsCoins = new Set<string>([...prevNoBars, ...(ctx.noBarsCoins || [])]);
  for (const coin of noBarsCoins) {
    if (!coinsMap[coin] && !excludedMap.has(coin)) {
      excludedMap.set(coin, {
        coin,
        weexSymbol: symbolLookup[coin] || `${coin}USDT`,
        universes: canonicalUniverses(coin, fixed20Requested, top30Selected),
        reason: 'NO_BARS_IN_WINDOW',
        historyDays: 0,
        barCount: 0,
        firstIso: null,
        lastIso: null
      });
    }
  }

  const excludedOrder = canonicalCoinSort(Array.from(excludedMap.keys()), fixed20Requested, top30Selected);
  const excludedCoins = excludedOrder.map((c) => excludedMap.get(c)!);
  const btc1mDays = readProbeBtc1mDays();

  const manifest: WeexHistoryManifest = {
    source: 'weex',
    endpoint: `${BASE_V3}/capi/v3/market/historyKlines`,
    timeframe: '15m',
    windowDays,
    windowStartTs,
    windowEndTs,
    windowStartIso: new Date(windowStartTs).toISOString(),
    windowEndIso: new Date(windowEndTs).toISOString(),
    minHistoryDays: MIN_HISTORY_DAYS,
    rateLimitPolicy: {
      weightHeader: 'x-remaining-weight-10s',
      minRemainingWeight10s: MIN_REMAINING_WEIGHT_10S,
      minIntervalMs: MIN_INTERVAL_MS,
      probeWeightPerCall: 7,
      probe10sBudget: 500,
      maxBackoffMs: MAX_BACKOFF_MS,
      reason:
        `Before every HTTP request, if x-remaining-weight-10s < ${MIN_REMAINING_WEIGHT_10S} wait for next 10s window; minimum interval ${MIN_INTERVAL_MS}ms (~2.8 req/s); exponential backoff up to 5 min on HTTP 429/-1003 so live scanner retains >=50% budget.`
    },
    forwardSelectionBiasNote:
      'WEEX-Top30 selected from live 24h WEEX swap turnover; this universe carries forward-selection / survivorship bias and must ALWAYS be evaluated alongside the pre-fixed Fixed-20 benchmark. Coins with <90 days history inside the window are excluded.',
    ambiguous15mBarPolicy: {
      mode: 'SL_FIRST_CONSERVATIVE',
      reason: `WEEX 1m depth=${btc1mDays}d, limit=100 bars/req makes full 180d*35coins 1m download impractical; M2 v2 strictly uses conservative SL-first ordering on ambiguous 15m bars and logs count/ratio.`
    },
    fixed20Requested,
    top30Selected,
    excludedCoins,
    coins: coinsMap
  };

  const json = JSON.stringify(manifest, null, 2) + '\n';
  fs.writeFileSync(MANIFEST_PATH, json, 'utf8');
  return { manifest, sha256: sha256Buffer(json) };
}

function writeManifestMeta(
  manifest: WeexHistoryManifest,
  startedAtIso: string,
  startWallMs: number,
  symbolByCoin: Record<string, string>,
  downloadedAtByCoin: Record<string, string>
) {
  let prevMeta: Partial<WeexHistoryManifestMeta> = {};
  if (fs.existsSync(MANIFEST_META_PATH)) {
    try {
      prevMeta = JSON.parse(fs.readFileSync(MANIFEST_META_PATH, 'utf8'));
    } catch {}
  }

  const mergedSymbols = { ...(prevMeta.symbolByCoin || {}), ...symbolByCoin };
  const mergedDownloads = { ...(prevMeta.downloadedAtByCoin || {}), ...downloadedAtByCoin };

  const fixed20Done = manifest.fixed20Requested.filter((c) => Boolean(manifest.coins[c])).length;
  const top30Done = manifest.top30Selected.filter((c) => Boolean(manifest.coins[c])).length;
  const status: WeexHistoryManifestMeta['status'] =
    fixed20Done >= manifest.fixed20Requested.length && top30Done >= manifest.top30Selected.length
      ? 'ALL_COMPLETE'
      : fixed20Done >= manifest.fixed20Requested.length
        ? 'FIXED20_COMPLETE'
        : 'IN_PROGRESS';

  const elapsedSec = Number(((Date.now() - startWallMs) / 1000).toFixed(2));
  const rps = elapsedSec > 0 ? Number((totalHttpRequests / elapsedSec).toFixed(2)) : 0;

  const meta: WeexHistoryManifestMeta = {
    source: 'weex',
    generatedAt: prevMeta.generatedAt || startedAtIso,
    updatedAt: new Date().toISOString(),
    status,
    progress: {
      fixed20Done,
      fixed20Total: manifest.fixed20Requested.length,
      top30Done,
      top30Total: manifest.top30Selected.length,
      excludedCount: manifest.excludedCoins.length
    },
    downloadStats: {
      totalRequests: totalHttpRequests,
      weightWaits: totalWeightWaits,
      rateLimit429Hits: totalRateLimit429Hits,
      lastRemainingWeight10s,
      elapsedSec,
      requestsPerSec: rps
    },
    symbolByCoin: mergedSymbols,
    downloadedAtByCoin: mergedDownloads
  };

  fs.writeFileSync(MANIFEST_META_PATH, JSON.stringify(meta, null, 2) + '\n', 'utf8');
}

function cleanupLegacyGzFiles(): number {
  if (!fs.existsSync(OUT_DIR)) return 0;
  let removed = 0;
  for (const name of fs.readdirSync(OUT_DIR)) {
    if (name.endsWith('.csv.gz')) {
      fs.unlinkSync(path.join(OUT_DIR, name));
      removed++;
    }
  }
  return removed;
}

function verifyCoinCsvsOnDisk(coin: string, existingEntry?: ManifestCoinEntry): boolean {
  const coinDir = path.join(OUT_DIR, coin);
  if (!fs.existsSync(coinDir)) return false;
  if (!existingEntry || !Array.isArray(existingEntry.files) || existingEntry.files.length === 0) return false;
  try {
    let totalBars = 0;
    for (const mf of existingEntry.files) {
      const absPath = path.join(OUT_DIR, mf.file);
      if (!fs.existsSync(absPath)) return false;
      const actualSha = sha256File(absPath);
      if (actualSha !== mf.sha256) return false;
      const parsed = parseMonthlyCsvBars(absPath);
      if (parsed.bars.length !== mf.bars) return false;
      totalBars += parsed.bars.length;
    }
    return totalBars === existingEntry.barCount && totalBars > 0;
  } catch {
    return false;
  }
}

async function main() {
  const isRebuildOnly = process.argv.includes('--rebuild-manifest');
  if (isRebuildOnly) {
    const removedGz = cleanupLegacyGzFiles();
    const { manifest, sha256 } = rebuildManifestFromDisk();
    let totalFiles = 0;
    for (const c of Object.values(manifest.coins)) totalFiles += c.files.length;
    console.log(
      `[WEEX REBUILD-MANIFEST] coins=${Object.keys(manifest.coins).length}, excluded=${manifest.excludedCoins.length}, ` +
        `monthlyCsvFiles=${totalFiles}, removedLegacyGz=${removedGz}, sha256=${sha256}`
    );
    return;
  }

  if (!fs.existsSync(PROBE_PATH)) {
    throw new Error(`Probe file missing at ${PROBE_PATH}. Run scripts/probeWeexHistory.ts first.`);
  }
  const probe = JSON.parse(fs.readFileSync(PROBE_PATH, 'utf8'));
  const probe15mDays = Number(probe?.depthByTimeframe?.BTCUSDT?.['15m']?.maxReachableDays || 0);
  if (probe15mDays < MIN_HISTORY_DAYS) {
    throw new Error(`WEEX 15m depth is ${probe15mDays}d (< ${MIN_HISTORY_DAYS}d required). Stopping.`);
  }

  const requestedDays = Math.min(180, Number(getArgVal('--days') || DEFAULT_WINDOW_DAYS), probe15mDays);
  const maxCoinsArg = Number(getArgVal('--max-coins') || 0);
  const fixedOnly = process.argv.includes('--fixed-only');
  const onlyCoinsArg = getArgVal('--coins');
  const onlyCoinsSet = onlyCoinsArg
    ? new Set(onlyCoinsArg.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean))
    : null;

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const removedGz = cleanupLegacyGzFiles();
  if (removedGz > 0) {
    console.log(`[WEEX FETCH] Removed ${removedGz} legacy .csv.gz file(s) from ${OUT_DIR}`);
  }

  let windowStartTs = DEFAULT_WINDOW_START_TS;
  let windowEndTs = DEFAULT_WINDOW_END_TS;
  let existingManifest: WeexHistoryManifest | null = null;
  if (fs.existsSync(MANIFEST_PATH)) {
    try {
      const prev = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) as WeexHistoryManifest;
      if (prev && prev.source === 'weex' && prev.windowStartTs && prev.windowEndTs) {
        existingManifest = prev;
        windowStartTs = prev.windowStartTs;
        windowEndTs = prev.windowEndTs;
      }
    } catch {}
  }

  const { fixed20Map, top30List } = await resolveUniverse();
  const top30Coins = top30List.map((r) => r.coin);

  const symbolByCoin: Record<string, string> = {};
  const downloadedAtByCoin: Record<string, string> = {};
  const noBarsCoins: string[] = [];

  // Ordered queue: Fixed-20 FIRST (exact manifest order), then WEEX-Top30 by current turnover
  const coinMeta = new Map<string, { weexSymbol: string; universes: Set<'Fixed-20' | 'WEEX-Top30'> }>();
  const fixed20Order = existingManifest?.fixed20Requested?.length ? existingManifest.fixed20Requested : FIXED_20_COINS;
  for (const coin of fixed20Order) {
    const sym = fixed20Map.get(coin) || `${coin}USDT`;
    symbolByCoin[coin] = sym;
    coinMeta.set(coin, { weexSymbol: sym, universes: new Set(['Fixed-20']) });
  }
  if (!fixedOnly) {
    for (const item of top30List) {
      symbolByCoin[item.coin] = item.weexSymbol;
      const existing = coinMeta.get(item.coin);
      if (existing) {
        existing.universes.add('WEEX-Top30');
      } else {
        coinMeta.set(item.coin, { weexSymbol: item.weexSymbol, universes: new Set(['WEEX-Top30']) });
      }
    }
  }

  // Initial deterministic manifest rebuild on disk before fetching
  const rebuildCtx: RebuildContext = {
    windowDays: requestedDays,
    windowStartTs,
    windowEndTs,
    top30Selected: top30Coins,
    symbolByCoin,
    noBarsCoins
  };
  let rebuilt = rebuildManifestFromDisk(rebuildCtx);
  existingManifest = rebuilt.manifest;

  const startedAtIso = new Date().toISOString();
  const startWallMs = Date.now();
  writeManifestMeta(rebuilt.manifest, startedAtIso, startWallMs, symbolByCoin, downloadedAtByCoin);

  let orderedCoins = Array.from(coinMeta.entries());
  if (onlyCoinsSet) {
    orderedCoins = orderedCoins.filter(([coin]) => onlyCoinsSet.has(coin));
  }
  const limitCoins = maxCoinsArg > 0 ? orderedCoins.slice(0, maxCoinsArg) : orderedCoins;

  console.log(
    `[WEEX FETCH] Starting download: window=${requestedDays}d (${rebuilt.manifest.windowStartIso} -> ${rebuilt.manifest.windowEndIso}), ` +
      `queue=${limitCoins.length}, minInterval=${MIN_INTERVAL_MS}ms, weightGuard<${MIN_REMAINING_WEIGHT_10S}`
  );

  let processedNow = 0;
  let dirtySinceFlush = 0;

  try {
    for (const [coin, meta] of limitCoins) {
      const existingEntry = existingManifest.coins[coin];
      if (existingEntry && verifyCoinCsvsOnDisk(coin, existingEntry)) {
        console.log(
          `[WEEX FETCH] SKIP ${coin} (${existingEntry.barCount} bars, ${existingEntry.files.length} files already verified)`
        );
        continue;
      }

      console.log(`[WEEX FETCH] Downloading ${coin} (${meta.weexSymbol}) [${Array.from(meta.universes).join('+')}]...`);
      const dedup = new Map<number, BarTuple>();
      const spanPerReq = 100 * MS_15M;
      let cursorEnd = windowEndTs;
      let consecutiveEmpty = 0;

      while (cursorEnd >= windowStartTs) {
        const chunkStart = Math.max(windowStartTs, cursorEnd - spanPerReq + MS_15M);
        const { bars } = await fetchWeexHistoryPage(meta.weexSymbol, chunkStart, cursorEnd, MIN_INTERVAL_MS);
        if (bars.length === 0) {
          consecutiveEmpty++;
          // Stop early if >= 16 consecutive empty chunks (~16.6 days empty -> listing boundary)
          if (consecutiveEmpty >= 16) break;
          cursorEnd = chunkStart - MS_15M;
          continue;
        }
        consecutiveEmpty = 0;
        let minTsInBatch = Infinity;
        for (const b of bars) {
          if (b[0] >= windowStartTs && b[0] <= windowEndTs) {
            dedup.set(b[0], b);
          }
          if (b[0] < minTsInBatch) minTsInBatch = b[0];
        }
        const nextEnd = Math.min(chunkStart - MS_15M, minTsInBatch - MS_15M);
        cursorEnd = Number.isFinite(nextEnd) ? nextEnd : chunkStart - MS_15M;
      }

      const sortedBars = Array.from(dedup.values()).sort((a, b) => a[0] - b[0]);
      if (sortedBars.length === 0) {
        console.warn(`[WEEX FETCH] No bars in window for ${coin} (${meta.weexSymbol}), marking NO_BARS_IN_WINDOW.`);
        noBarsCoins.push(coin);
        dirtySinceFlush++;
        processedNow++;
      } else {
        const files = writeCoinMonthlyCsvs(coin, sortedBars);
        const stats = analyzeBars(sortedBars, windowStartTs, windowEndTs);
        downloadedAtByCoin[coin] = new Date().toISOString();
        processedNow++;
        dirtySinceFlush++;
        const exclNote = stats.historyDays < MIN_HISTORY_DAYS ? ` [EXCLUDED < ${MIN_HISTORY_DAYS}d]` : '';
        console.log(
          `[WEEX FETCH] SAVED ${coin}: files=${files.length}, bars=${sortedBars.length}/${stats.expectedBars}, ` +
            `days=${stats.historyDays}, missing=${stats.missingBars}, gaps=${stats.gaps.length}${exclNote}`
        );
      }

      if (dirtySinceFlush >= CHECKPOINT_EVERY_COINS) {
        rebuilt = rebuildManifestFromDisk(rebuildCtx);
        existingManifest = rebuilt.manifest;
        writeManifestMeta(rebuilt.manifest, startedAtIso, startWallMs, symbolByCoin, downloadedAtByCoin);
        dirtySinceFlush = 0;
        console.log(`[WEEX FETCH CHECKPOINT] manifest.json rebuilt, sha256=${rebuilt.sha256.slice(0, 16)}`);
      }
    }
  } finally {
    // Always rebuild manifest cleanly from disk before exit
    rebuilt = rebuildManifestFromDisk(rebuildCtx);
    writeManifestMeta(rebuilt.manifest, startedAtIso, startWallMs, symbolByCoin, downloadedAtByCoin);
  }

  let totalBytes = 0;
  let totalFiles = 0;
  for (const entry of Object.values(rebuilt.manifest.coins)) {
    for (const mf of entry.files) {
      totalFiles++;
      const p = path.join(OUT_DIR, mf.file);
      if (fs.existsSync(p)) totalBytes += fs.statSync(p).size;
    }
  }
  const totalMb = totalBytes / (1024 * 1024);

  console.log(
    `[WEEX FETCH DONE] newlyProcessed=${processedNow}, coinsInManifest=${Object.keys(rebuilt.manifest.coins).length}, ` +
      `excluded=${rebuilt.manifest.excludedCoins.length}, monthlyCsvFiles=${totalFiles}, csvSize=${totalMb.toFixed(2)} MB, ` +
      `manifestSha256=${rebuilt.sha256}`
  );
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch((err) => {
    console.error('[WEEX FETCH FATAL]', err);
    process.exit(1);
  });
}
