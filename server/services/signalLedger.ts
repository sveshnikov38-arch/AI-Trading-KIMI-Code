import fs from 'fs';
import path from 'path';
import { isMainThread } from 'worker_threads';
import { setFunnelObserver } from './funnelCounters.ts';

export const LEDGER_MIN_SCORE = 60;
export const LEDGER_DAILY_CAP = 4000;
export const LEDGER_MAX_STAGES_PER_ID = 8;
export const LEDGER_MEMORY_TTL_MS = 2 * 60 * 60 * 1000;
export const INTERVAL_15M_MS = 15 * 60 * 1000;
const ERROR_LOG_THROTTLE_MS = 60 * 1000;

export interface SignalLedgerRecordMeta {
  id: string;
  sym: string;
  ts: number;
  dateStr: string;
  stageKeys: Set<string>;
  stageCount: number;
}

export interface SignalLedgerObserveOptions {
  dir?: string;
  minScore?: number;
  enabled?: boolean;
  isMainThread?: boolean;
  disabledEnv?: string;
  now?: number;
}

export interface SignalLedgerEntry {
  k: 'sig';
  v: 1;
  id: string;
  ts: number;
  sym: string;
  side: 'LONG' | 'SHORT';
  pat: string;
  score: number;
  px: number;
  reg: string | null;
  dq: string | null;
  rsi: number | null;
  chg: number | null;
  vol: number | null;
  agents: null;
}

export interface SignalLedgerStageEntry {
  k: 'stage';
  id: string;
  ts: number;
  s: string;
  r: string;
}

let lastProcessedSnapshotTs: number | null = null;
const recordsById = new Map<string, SignalLedgerRecordMeta>();
const latestIdBySymbol = new Map<string, string>();
const dailyPrimaryCounts = new Map<string, number>();
const dailyCapLoggedDates = new Set<string>();
const seededDates = new Set<string>();
const ensuredDirs = new Set<string>();
let writeChain: Promise<void> = Promise.resolve();
let lastWriteErrorLogTs = 0;
let ledgerEnabledProvider: (() => boolean | undefined) | null = null;

export function setSignalLedgerEnabledProvider(fn: (() => boolean | undefined) | null): void {
  ledgerEnabledProvider = fn;
}

export function normalizeLedgerSymbol(rawSymbol: string): string {
  return String(rawSymbol || '')
    .split(':')[0]
    .replace(/[\/:]/g, '')
    .toUpperCase();
}

export function utcDateString(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

export function buildSignalLedgerId(
  intervalStartMs: number,
  normSym: string,
  side: 'LONG' | 'SHORT',
  pattern: string
): string {
  return `${intervalStartMs}|${normSym}|${side === 'LONG' ? 'L' : 'S'}|${pattern}`;
}

function getEffectiveMinScore(override?: number): number {
  if (typeof override === 'number' && Number.isFinite(override)) {
    return override;
  }
  const raw = process.env.SIGNAL_LEDGER_MIN_SCORE;
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return LEDGER_MIN_SCORE;
}

export function resolveSignalLedgerDir(override?: string): string {
  if (override) return path.resolve(override);
  if (process.env.SIGNAL_LEDGER_DIR) return path.resolve(process.env.SIGNAL_LEDGER_DIR);
  return path.resolve(process.cwd(), 'data', 'signal_ledger');
}

function isLedgerActive(options?: SignalLedgerObserveOptions): boolean {
  const mainThread = options?.isMainThread !== undefined ? options.isMainThread : isMainThread;
  if (!mainThread) return false;

  const isTest = Boolean(process.env.VITEST || process.env.NODE_ENV === 'test');
  if (isTest && !options?.dir && !process.env.SIGNAL_LEDGER_DIR) {
    return false;
  }

  const disabledEnv =
    options?.disabledEnv !== undefined ? options.disabledEnv : process.env.SIGNAL_LEDGER_DISABLED;
  if (disabledEnv === '1' || disabledEnv === 'true') {
    return false;
  }

  const enabledSetting =
    options?.enabled !== undefined
      ? options.enabled
      : ledgerEnabledProvider
        ? ledgerEnabledProvider()
        : undefined;
  if (enabledSetting === false) {
    return false;
  }

  return true;
}

function logLedgerWriteError(err: unknown): void {
  const now = Date.now();
  if (now - lastWriteErrorLogTs < ERROR_LOG_THROTTLE_MS) return;
  lastWriteErrorLogTs = now;
  const msg = err instanceof Error ? err.message : String(err);
  console.warn(`[LEDGER] Write/IO error (non-blocking): ${msg}`);
}

function pruneStaleMemory(nowMs: number): void {
  for (const [id, rec] of recordsById.entries()) {
    if (nowMs - rec.ts > LEDGER_MEMORY_TTL_MS) {
      recordsById.delete(id);
      if (latestIdBySymbol.get(rec.sym) === id) {
        latestIdBySymbol.delete(rec.sym);
      }
    }
  }
}

function seedDayFromDiskIfNeeded(dir: string, dateStr: string, nowMs: number): void {
  const seedKey = `${dir}::${dateStr}`;
  if (seededDates.has(seedKey)) return;
  seededDates.add(seedKey);

  try {
    const filePath = path.join(dir, `ledger-${dateStr}.jsonl`);
    if (!fs.existsSync(filePath)) return;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw) return;

    let sigCount = 0;
    const lines = raw.split(/\r?\n/);
    for (const line of lines) {
      if (!line) continue;
      try {
        const parsed = JSON.parse(line);
        if (!parsed || typeof parsed !== 'object') continue;
        if (parsed.k === 'sig' && typeof parsed.id === 'string') {
          sigCount++;
          const sigTs = Number(parsed.ts || 0);
          if (nowMs - sigTs <= LEDGER_MEMORY_TTL_MS) {
            const sym = String(parsed.sym || '');
            recordsById.set(parsed.id, {
              id: parsed.id,
              sym,
              ts: sigTs,
              dateStr,
              stageKeys: new Set(),
              stageCount: 0
            });
            if (sym) latestIdBySymbol.set(sym, parsed.id);
          }
        } else if (parsed.k === 'stage' && typeof parsed.id === 'string') {
          const rec = recordsById.get(parsed.id);
          if (rec) {
            const sk = `${String(parsed.s || '')}|${String(parsed.r || '')}`;
            if (!rec.stageKeys.has(sk)) {
              rec.stageKeys.add(sk);
              rec.stageCount++;
            }
          }
        }
      } catch {
        // Ignore malformed historical line
      }
    }
    dailyPrimaryCounts.set(dateStr, sigCount);
  } catch (err) {
    logLedgerWriteError(err);
  }
}

function appendJsonLine(dir: string, fileName: string, payload: SignalLedgerEntry | SignalLedgerStageEntry): void {
  const line = JSON.stringify(payload) + '\n';
  const filePath = path.join(dir, fileName);

  writeChain = writeChain.then(async () => {
    try {
      if (!ensuredDirs.has(dir)) {
        fs.mkdirSync(dir, { recursive: true });
        ensuredDirs.add(dir);
      }
      await fs.promises.appendFile(filePath, line, 'utf8');
    } catch (err) {
      ensuredDirs.delete(dir);
      logLedgerWriteError(err);
    }
  });
}

export function observeSignalSnapshot(
  snapshot: any,
  options?: SignalLedgerObserveOptions
): void {
  try {
    if (!isLedgerActive(options)) return;
    if (!snapshot || typeof snapshot !== 'object' || !Array.isArray(snapshot.data) || snapshot.data.length === 0) {
      return;
    }

    const snapTs =
      typeof snapshot.lastUpdated === 'number' && Number.isFinite(snapshot.lastUpdated)
        ? snapshot.lastUpdated
        : null;

    if (snapTs !== null && snapTs === lastProcessedSnapshotTs) {
      return;
    }
    if (snapTs !== null) {
      lastProcessedSnapshotTs = snapTs;
    }

    const nowMs = options?.now ?? Date.now();
    const minScore = getEffectiveMinScore(options?.minScore);
    const dir = resolveSignalLedgerDir(options?.dir);

    pruneStaleMemory(nowMs);

    for (const sig of snapshot.data) {
      if (!sig || typeof sig !== 'object') continue;
      if (sig.isFallback === true) continue;
      if (!sig.signal || sig.signal === 'NEUTRAL') continue;

      const scoreVal = Number(sig.aiScore ?? sig.score ?? 0);
      if (!Number.isFinite(scoreVal) || scoreVal < minScore) continue;

      const pxVal = Number(sig.price);
      if (!Number.isFinite(pxVal) || pxVal <= 0) continue;

      const rawSym = sig.rawSymbol || sig.symbol;
      if (!rawSym || typeof rawSym !== 'string') continue;
      const normSym = normalizeLedgerSymbol(rawSym);
      if (!normSym) continue;

      const side: 'LONG' | 'SHORT' =
        sig.side === 'LONG' ||
        sig.signal === 'LONG' ||
        (typeof sig.signal === 'string' && sig.signal.includes('BUY'))
          ? 'LONG'
          : 'SHORT';

      const pat = String(sig.matchedPattern || sig.patternName || 'None');
      const eventTs =
        snapTs ??
        (typeof sig.timestamp === 'number' && Number.isFinite(sig.timestamp) ? sig.timestamp : nowMs);
      const intervalStartMs = Math.floor(eventTs / INTERVAL_15M_MS) * INTERVAL_15M_MS;
      const id = buildSignalLedgerId(intervalStartMs, normSym, side, pat);
      const dateStr = utcDateString(eventTs);

      seedDayFromDiskIfNeeded(dir, dateStr, nowMs);

      if (recordsById.has(id)) continue;

      const dailyCount = dailyPrimaryCounts.get(dateStr) || 0;
      if (dailyCount >= LEDGER_DAILY_CAP) {
        if (!dailyCapLoggedDates.has(dateStr)) {
          dailyCapLoggedDates.add(dateStr);
          console.log('[LEDGER] daily cap');
        }
        continue;
      }

      recordsById.set(id, {
        id,
        sym: normSym,
        ts: eventTs,
        dateStr,
        stageKeys: new Set(),
        stageCount: 0
      });
      latestIdBySymbol.set(normSym, id);
      dailyPrimaryCounts.set(dateStr, dailyCount + 1);

      const entry: SignalLedgerEntry = {
        k: 'sig',
        v: 1,
        id,
        ts: eventTs,
        sym: normSym,
        side,
        pat,
        score: scoreVal,
        px: pxVal,
        reg: typeof sig.marketRegime === 'string' ? sig.marketRegime : null,
        dq: typeof sig.dataQuality === 'string' ? sig.dataQuality : null,
        rsi: typeof sig.rsi === 'number' && Number.isFinite(sig.rsi) ? sig.rsi : null,
        chg: typeof sig.change24h === 'number' && Number.isFinite(sig.change24h) ? sig.change24h : null,
        vol: typeof sig.volume === 'number' && Number.isFinite(sig.volume) ? sig.volume : null,
        agents: null
      };

      appendJsonLine(dir, `ledger-${dateStr}.jsonl`, entry);
    }
  } catch (err) {
    logLedgerWriteError(err);
  }
}

export function observeFunnelStage(
  stage: string,
  reason: string,
  symbol?: string,
  options?: SignalLedgerObserveOptions
): void {
  try {
    if (!isLedgerActive(options)) return;
    if (!symbol || typeof symbol !== 'string') return;

    const normSym = normalizeLedgerSymbol(symbol);
    if (!normSym) return;

    const nowMs = options?.now ?? Date.now();
    pruneStaleMemory(nowMs);

    let targetRec: SignalLedgerRecordMeta | undefined;
    const latestId = latestIdBySymbol.get(normSym);
    if (latestId) {
      targetRec = recordsById.get(latestId);
    }
    if (!targetRec) {
      for (const rec of recordsById.values()) {
        if (rec.sym === normSym && (!targetRec || rec.ts > targetRec.ts)) {
          targetRec = rec;
        }
      }
      if (targetRec) {
        latestIdBySymbol.set(normSym, targetRec.id);
      }
    }
    if (!targetRec) return;

    if (targetRec.stageCount >= LEDGER_MAX_STAGES_PER_ID) return;

    const stageKey = `${stage}|${reason}`;
    if (targetRec.stageKeys.has(stageKey)) return;

    targetRec.stageKeys.add(stageKey);
    targetRec.stageCount++;

    const dir = resolveSignalLedgerDir(options?.dir);
    const dateStr = utcDateString(nowMs);
    const stageEntry: SignalLedgerStageEntry = {
      k: 'stage',
      id: targetRec.id,
      ts: nowMs,
      s: stage,
      r: reason
    };

    appendJsonLine(dir, `ledger-${dateStr}.jsonl`, stageEntry);
  } catch (err) {
    logLedgerWriteError(err);
  }
}

export function registerSignalLedgerFunnelHook(): void {
  if (!isMainThread) return;
  setFunnelObserver((stage, reason, symbol) => {
    observeFunnelStage(stage, reason, symbol);
  });
}

if (isMainThread) {
  registerSignalLedgerFunnelHook();
}

export async function flushSignalLedger(): Promise<void> {
  await writeChain;
}

export function getSignalLedgerMemorySizeForTest(): number {
  return recordsById.size;
}

export function resetSignalLedgerForTest(): void {
  lastProcessedSnapshotTs = null;
  recordsById.clear();
  latestIdBySymbol.clear();
  dailyPrimaryCounts.clear();
  dailyCapLoggedDates.clear();
  seededDates.clear();
  ensuredDirs.clear();
  lastWriteErrorLogTs = 0;
  ledgerEnabledProvider = null;
}
