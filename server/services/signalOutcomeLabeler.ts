import fs from 'fs';
import path from 'path';
import { isMainThread } from 'worker_threads';
import { fetchGapCandles, type GapCandleResult } from './gapCandleFetcher.ts';
import { resolveSignalLedgerDir, utcDateString, type SignalLedgerEntry } from './signalLedger.ts';

export const LABELER_INTERVAL_MS = 30 * 60 * 1000;
export const LABELER_AGE_THRESHOLD_MS = (24 * 60 + 10) * 60 * 1000;
export const LABELER_BATCH_WINDOW_MS = 23 * 60 * 60 * 1000;
export const LABELER_MAX_FETCH_WINDOW_MS = 47 * 60 * 60 * 1000;
export const LABELER_MAX_SYMBOLS_PER_RUN = 6;
export const LABELER_MAX_ATTEMPTS = 3;
export const LABELER_STARTUP_LOOKBACK_DAYS = 3;
export const LABELER_MAX_AGE_DAYS = 10;

export interface HorizonOutcome {
  g: number;
  mfe: number;
  mae: number;
}

export interface SignalOutcomeEntry {
  k: 'out';
  v: 1;
  id: string;
  tf: string;
  complete: boolean;
  reason?: string;
  h1: HorizonOutcome | null;
  h4: HorizonOutcome | null;
  h24: HorizonOutcome | null;
}

export interface LabelerRunOptions {
  dir?: string;
  now?: number;
  maxAgeDays?: number;
  enabled?: boolean;
  disabledEnv?: string;
  isMainThread?: boolean;
  exchange?: any;
  getExchange?: () => any;
  fetchCandles?: (exchange: any, symbol: string, fromTs: number, toTs: number) => Promise<GapCandleResult>;
}

export interface LabelerRunResult {
  skipped: boolean;
  skipReason?: string;
  processedSymbols: number;
  outcomesWritten: number;
  completeTrueCount: number;
  completeFalseCount: number;
  retriesQueued: number;
}

const labeledIdsByDir = new Map<string, Set<string>>();
const loadedStartupByDir = new Set<string>();
const attemptsById = new Map<string, number>();
let labelerTimer: NodeJS.Timeout | null = null;
let isRunInProgress = false;

function round4(val: number): number {
  return Number(val.toFixed(4));
}

export function inferTimeframeMs(tf?: string, candles?: any[][]): number {
  if (tf === '1m') return 60 * 1000;
  if (tf === '5m') return 5 * 60 * 1000;
  if (tf === '15m') return 15 * 60 * 1000;
  if (tf === '1h') return 60 * 60 * 1000;

  if (Array.isArray(candles) && candles.length >= 2) {
    const diffs: number[] = [];
    for (let i = 1; i < Math.min(candles.length, 20); i++) {
      const d = Number(candles[i][0]) - Number(candles[i - 1][0]);
      if (d > 0) diffs.push(d);
    }
    if (diffs.length > 0) {
      diffs.sort((a, b) => a - b);
      return diffs[Math.floor(diffs.length / 2)];
    }
  }
  return 5 * 60 * 1000;
}

export function toWeexUnifiedSymbol(normSym: string): string {
  const clean = String(normSym || '').trim().toUpperCase();
  if (!clean) return clean;
  if (clean.includes('/') && clean.includes(':')) return clean;
  if (clean.endsWith('USDT') && !clean.includes('/')) {
    return `${clean.slice(0, -4)}/USDT:USDT`;
  }
  return clean;
}

/**
 * Computes gross return `g`, `mfe`, and `mae` (all in % from `px` with side sign)
 * on candles strictly after the candle containing `ts` (`openTime > ts`)
 * with `closeTime = openTime + tfMs <= ts + horizonHours * 3600_000`.
 * Returns `null` if candles do not adequately cover the horizon.
 */
export function computeHorizonOutcome(
  sig: Pick<SignalLedgerEntry, 'ts' | 'px' | 'side'>,
  candles: any[][],
  tfMs: number,
  horizonHours: 1 | 4 | 24
): HorizonOutcome | null {
  if (!sig || !(sig.px > 0) || !Number.isFinite(sig.ts) || !Array.isArray(candles) || candles.length === 0) {
    return null;
  }

  const hMs = horizonHours * 3600 * 1000;
  const cutoffCloseTs = sig.ts + hMs;

  const eligible: Array<[number, number, number, number, number]> = [];
  for (const c of candles) {
    if (!Array.isArray(c) || c.length < 5) continue;
    const openTime = Number(c[0]);
    const open = Number(c[1]);
    const high = Number(c[2]);
    const low = Number(c[3]);
    const close = Number(c[4]);
    if (
      !Number.isFinite(openTime) ||
      !(open > 0) ||
      !(high > 0) ||
      !(low > 0) ||
      !(close > 0)
    ) {
      continue;
    }
    // Exclude the candle containing `ts` (which has pre-signal price action)
    if (openTime <= sig.ts) continue;
    const closeTime = openTime + tfMs;
    if (closeTime <= cutoffCloseTs) {
      eligible.push([openTime, open, high, low, close]);
    }
  }

  if (eligible.length === 0) return null;

  eligible.sort((a, b) => a[0] - b[0]);

  const firstOpen = eligible[0][0];
  const lastCloseTime = eligible[eligible.length - 1][0] + tfMs;

  // Start must not be delayed more than 1 candle past ts + tfMs
  if (firstOpen > sig.ts + 2 * tfMs) {
    return null;
  }
  // End must reach within 1 candle of ts + hMs
  if (lastCloseTime < cutoffCloseTs - tfMs) {
    return null;
  }
  // Require reasonable bar density to reject heavily truncated/gapped datasets
  const minExpectedBars = Math.max(1, Math.floor((hMs / tfMs) * 0.8) - 1);
  if (eligible.length < minExpectedBars) {
    return null;
  }

  const lastClose = eligible[eligible.length - 1][4];
  let maxHigh = -Infinity;
  let minLow = Infinity;
  for (const bar of eligible) {
    if (bar[2] > maxHigh) maxHigh = bar[2];
    if (bar[3] < minLow) minLow = bar[3];
  }

  let g: number;
  let rawMfe: number;
  let rawMae: number;
  if (sig.side === 'SHORT') {
    g = ((sig.px - lastClose) / sig.px) * 100;
    rawMfe = ((sig.px - minLow) / sig.px) * 100;
    rawMae = ((sig.px - maxHigh) / sig.px) * 100;
  } else {
    g = ((lastClose - sig.px) / sig.px) * 100;
    rawMfe = ((maxHigh - sig.px) / sig.px) * 100;
    rawMae = ((minLow - sig.px) / sig.px) * 100;
  }

  return {
    g: round4(g),
    mfe: round4(Math.max(0, rawMfe)),
    mae: round4(Math.min(0, rawMae))
  };
}

function isLabelerActive(options?: LabelerRunOptions): boolean {
  const mainThread = options?.isMainThread !== undefined ? options.isMainThread : isMainThread;
  if (!mainThread) return false;

  const isTest = Boolean(process.env.VITEST || process.env.NODE_ENV === 'test');
  if (isTest && !options?.dir && !process.env.SIGNAL_LEDGER_DIR) {
    return false;
  }

  const disabledEnv =
    options?.disabledEnv !== undefined ? options.disabledEnv : process.env.SIGNAL_LABELER_DISABLED;
  if (disabledEnv === '1' || disabledEnv === 'true') {
    return false;
  }

  if (options?.enabled === false) {
    return false;
  }

  return true;
}

export function resolveLabelerMaxAgeDays(override?: number): number {
  if (typeof override === 'number' && Number.isFinite(override) && override >= 1) {
    return Math.floor(override);
  }
  const raw = process.env.SIGNAL_LABELER_MAX_AGE_DAYS;
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 1) {
      return Math.floor(parsed);
    }
  }
  return LABELER_MAX_AGE_DAYS;
}

export function loadRecentLabeledIds(dir: string, _nowMs?: number, _lookbackDays?: number): Set<string> {
  let set = labeledIdsByDir.get(dir);
  if (!set) {
    set = new Set<string>();
    labeledIdsByDir.set(dir, set);
  }
  if (loadedStartupByDir.has(dir)) {
    return set;
  }
  loadedStartupByDir.add(dir);

  try {
    if (!fs.existsSync(dir)) return set;
    const outcomeFiles = fs
      .readdirSync(dir)
      .filter((f) => /^outcomes-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
      .sort();

    for (const fileName of outcomeFiles) {
      const outPath = path.join(dir, fileName);
      let raw = '';
      try {
        raw = fs.readFileSync(outPath, 'utf8');
      } catch {
        continue;
      }
      for (const line of raw.split(/\r?\n/)) {
        if (!line) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed && parsed.k === 'out' && typeof parsed.id === 'string') {
            set.add(parsed.id);
          }
        } catch {
          // Ignore malformed line
        }
      }
    }
  } catch {
    // Non-blocking
  }
  return set;
}

function readUnlabeledEligibleSignals(
  dir: string,
  labeledIds: Set<string>,
  nowMs: number,
  maxAgeDays = LABELER_MAX_AGE_DAYS
): SignalLedgerEntry[] {
  const eligible: SignalLedgerEntry[] = [];
  if (!fs.existsSync(dir)) return eligible;

  const cutoffDateStr = utcDateString(nowMs - maxAgeDays * 24 * 3600 * 1000);
  const files = fs
    .readdirSync(dir)
    .filter((f) => {
      const m = f.match(/^ledger-(\d{4}-\d{2}-\d{2})\.jsonl$/);
      if (!m) return false;
      return m[1] >= cutoffDateStr;
    })
    .sort();

  const seenIds = new Set<string>();
  for (const fileName of files) {
    const filePath = path.join(dir, fileName);
    let raw = '';
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch {
      continue;
    }
    for (const line of raw.split(/\r?\n/)) {
      if (!line) continue;
      try {
        const parsed = JSON.parse(line);
        if (!parsed || parsed.k !== 'sig' || typeof parsed.id !== 'string') continue;
        if (seenIds.has(parsed.id) || labeledIds.has(parsed.id)) continue;
        const sigTs = Number(parsed.ts);
        const px = Number(parsed.px);
        if (!Number.isFinite(sigTs) || !(px > 0)) continue;
        if (nowMs - sigTs < LABELER_AGE_THRESHOLD_MS) continue;
        seenIds.add(parsed.id);
        eligible.push(parsed as SignalLedgerEntry);
      } catch {
        // Skip malformed line
      }
    }
  }
  return eligible;
}

async function appendOutcomeLine(dir: string, dateStr: string, outcome: SignalOutcomeEntry): Promise<void> {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const filePath = path.join(dir, `outcomes-${dateStr}.jsonl`);
  await fs.promises.appendFile(filePath, JSON.stringify(outcome) + '\n', 'utf8');
}

export async function runSignalOutcomeLabelerOnce(options?: LabelerRunOptions): Promise<LabelerRunResult> {
  const empty: LabelerRunResult = {
    skipped: true,
    processedSymbols: 0,
    outcomesWritten: 0,
    completeTrueCount: 0,
    completeFalseCount: 0,
    retriesQueued: 0
  };

  if (!isLabelerActive(options)) {
    return { ...empty, skipReason: 'disabled' };
  }

  const exchange = options?.exchange !== undefined ? options.exchange : options?.getExchange?.();
  if (!exchange) {
    return { ...empty, skipReason: 'no_exchange' };
  }

  const nowMs = options?.now ?? Date.now();
  const maxAgeDays = resolveLabelerMaxAgeDays(options?.maxAgeDays);
  const dir = resolveSignalLedgerDir(options?.dir);
  const labeledIds = loadRecentLabeledIds(dir, nowMs);
  const candidates = readUnlabeledEligibleSignals(dir, labeledIds, nowMs, maxAgeDays);

  if (candidates.length === 0) {
    return { ...empty, skipped: false, skipReason: 'no_candidates' };
  }

  const bySym = new Map<string, SignalLedgerEntry[]>();
  for (const sig of candidates) {
    const arr = bySym.get(sig.sym) || [];
    arr.push(sig);
    bySym.set(sig.sym, arr);
  }

  for (const arr of bySym.values()) {
    arr.sort((a, b) => a.ts - b.ts);
  }

  const sortedSymbols = Array.from(bySym.entries())
    .sort((a, b) => a[1][0].ts - b[1][0].ts)
    .slice(0, LABELER_MAX_SYMBOLS_PER_RUN);

  const fetcher = options?.fetchCandles || fetchGapCandles;

  let outcomesWritten = 0;
  let completeTrueCount = 0;
  let completeFalseCount = 0;
  let retriesQueued = 0;

  for (const [sym, sigs] of sortedSymbols) {
    const firstTs = sigs[0].ts;
    const batch = sigs.filter((s) => s.ts <= firstTs + LABELER_BATCH_WINDOW_MS);
    const maxSigTs = batch[batch.length - 1].ts;
    const fromTs = firstTs;
    const toTs = Math.min(firstTs + LABELER_MAX_FETCH_WINDOW_MS, maxSigTs + 24 * 3600 * 1000);

    let res: GapCandleResult;
    try {
      res = await fetcher(exchange, toWeexUnifiedSymbol(sym), fromTs, toTs);
    } catch (err: any) {
      res = { ok: false, reason: 'FETCH_ERROR', error: err?.message || String(err) };
    }

    if (res && res.ok && Array.isArray(res.candles) && res.candles.length > 0) {
      const sortedCandles = [...res.candles].sort((a, b) => Number(a[0]) - Number(b[0]));
      const tfLabel = res.timeframe || '5m';
      const tfMs = inferTimeframeMs(res.timeframe, sortedCandles);

      for (const sig of batch) {
        const h1 = computeHorizonOutcome(sig, sortedCandles, tfMs, 1);
        const h4 = computeHorizonOutcome(sig, sortedCandles, tfMs, 4);
        const h24 = computeHorizonOutcome(sig, sortedCandles, tfMs, 24);
        const complete = Boolean(h1 && h4 && h24) && res.complete !== false;

        const outEntry: SignalOutcomeEntry = {
          k: 'out',
          v: 1,
          id: sig.id,
          tf: tfLabel,
          complete,
          ...(complete ? {} : { reason: res.complete === false ? 'INCOMPLETE_FETCH' : 'INCOMPLETE_CANDLES' }),
          h1,
          h4,
          h24
        };

        try {
          await appendOutcomeLine(dir, utcDateString(sig.ts), outEntry);
          labeledIds.add(sig.id);
          attemptsById.delete(sig.id);
          outcomesWritten++;
          if (complete) completeTrueCount++;
          else completeFalseCount++;
        } catch {
          // Non-blocking
        }
      }
    } else {
      const failReason = res?.reason || res?.error || 'FETCH_ERROR';
      for (const sig of batch) {
        const nextAttempt = (attemptsById.get(sig.id) || 0) + 1;
        attemptsById.set(sig.id, nextAttempt);

        if (nextAttempt >= LABELER_MAX_ATTEMPTS) {
          const failEntry: SignalOutcomeEntry = {
            k: 'out',
            v: 1,
            id: sig.id,
            tf: res?.timeframe || '5m',
            complete: false,
            reason: failReason,
            h1: null,
            h4: null,
            h24: null
          };
          try {
            await appendOutcomeLine(dir, utcDateString(sig.ts), failEntry);
            labeledIds.add(sig.id);
            attemptsById.delete(sig.id);
            outcomesWritten++;
            completeFalseCount++;
          } catch {
            // Non-blocking
          }
        } else {
          retriesQueued++;
        }
      }
    }
  }

  return {
    skipped: false,
    processedSymbols: sortedSymbols.length,
    outcomesWritten,
    completeTrueCount,
    completeFalseCount,
    retriesQueued
  };
}

export function startSignalOutcomeLabeler(deps: {
  getExchange: () => any;
  getEnabled?: () => boolean | undefined;
}): void {
  if (!isMainThread) return;
  const isTest = Boolean(process.env.VITEST || process.env.NODE_ENV === 'test');
  if (isTest) return;

  if (labelerTimer) return;

  const runTick = async () => {
    if (isRunInProgress) return;
    isRunInProgress = true;
    try {
      await runSignalOutcomeLabelerOnce({
        getExchange: deps.getExchange,
        enabled: deps.getEnabled ? deps.getEnabled() : undefined
      });
    } catch (err: any) {
      console.warn(`[SIGNAL LABELER] Tick error (non-blocking): ${err?.message || err}`);
    } finally {
      isRunInProgress = false;
    }
  };

  // Load recent outcome IDs at startup (non-blocking)
  try {
    loadRecentLabeledIds(resolveSignalLedgerDir(), Date.now());
  } catch {}

  labelerTimer = setInterval(runTick, LABELER_INTERVAL_MS);
  labelerTimer.unref();

  // Schedule an initial non-blocking check shortly after startup
  const bootTimer = setTimeout(runTick, 60 * 1000);
  bootTimer.unref();
}

export function resetSignalOutcomeLabelerForTest(): void {
  labeledIdsByDir.clear();
  loadedStartupByDir.clear();
  attemptsById.clear();
  isRunInProgress = false;
  if (labelerTimer) {
    clearInterval(labelerTimer);
    labelerTimer = null;
  }
}
