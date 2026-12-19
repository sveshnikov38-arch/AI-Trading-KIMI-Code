import fs from 'fs';
import path from 'path';

export const ARCHIVE_FILE_PATH = path.join(process.cwd(), 'data', 'trades-archive.jsonl');

export interface TradePartitionResult {
  keep: any[];
  toArchive: any[];
}

export interface ConfirmedArchiveAppendResult {
  appended: number;
  filePath: string;
  bytesBefore: number;
  bytesAfter: number;
}

const archiveWriteChains = new Map<string, Promise<void>>();

function closeTimestampForRetention(trade: any): number {
  const raw = trade?.closeTime ?? trade?.closedAt;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const parsed = raw ? new Date(raw).getTime() : 0;
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Retention and hard-cap planning is pure: callers must confirm the archive
 * append before replacing their live array with `keep`. Every non-CLOSED state
 * is retained, including OPEN_UNKNOWN and PENDING_OPEN, even above the cap.
 */
export function planTradeRetention(
  trades: any[],
  retentionDays: number = 30,
  maxLiveTrades?: number
): TradePartitionResult {
  const partitioned = partitionTradesForArchive(trades, retentionDays);
  const cap = typeof maxLiveTrades === 'number' && Number.isFinite(maxLiveTrades)
    ? Math.max(0, Math.floor(maxLiveTrades))
    : null;
  if (cap === null || partitioned.keep.length <= cap) return partitioned;

  const active = partitioned.keep.filter(trade => trade?.status !== 'CLOSED');
  const closed = partitioned.keep
    .map((trade, index) => ({ trade, index }))
    .filter(item => item.trade?.status === 'CLOSED')
    .sort((a, b) => closeTimestampForRetention(b.trade) - closeTimestampForRetention(a.trade) || a.index - b.index);
  const closedSlots = Math.max(0, cap - active.length);
  const retainedClosedIndexes = new Set(closed.slice(0, closedSlots).map(item => item.index));
  const overflow = closed.slice(closedSlots).map(item => item.trade);

  return {
    keep: partitioned.keep.filter((trade, index) => trade?.status !== 'CLOSED' || retainedClosedIndexes.has(index)),
    toArchive: [...partitioned.toArchive, ...overflow]
  };
}

/**
 * Pure function partitioning trades for retention archiving.
 * Strictly moves only trades where status === 'CLOSED' and closeTime is older than retentionDays.
 * All other trades (non-CLOSED or CLOSED within retention window) are preserved in their original order.
 */
export function partitionTradesForArchive(trades: any[], retentionDays: number = 30): TradePartitionResult {
  if (!Array.isArray(trades) || trades.length === 0) {
    return { keep: [], toArchive: [] };
  }

  const now = Date.now();
  const retentionMs = retentionDays * 24 * 60 * 60 * 1000;
  const keep: any[] = [];
  const toArchive: any[] = [];

  for (const trade of trades) {
    // Retention is not a cleanup validator: malformed/unexpected entries are
    // preserved rather than silently deleted. Only exact CLOSED is removable.
    if (!trade) {
      keep.push(trade);
      continue;
    }

    // Strict status check: only exact 'CLOSED' string is eligible for archiving
    if (trade.status === 'CLOSED') {
      const rawCloseTime = trade.closeTime ?? trade.closedAt;
      const closeTime = typeof rawCloseTime === 'number'
        ? rawCloseTime
        : (rawCloseTime ? new Date(rawCloseTime).getTime() : 0);

      if (closeTime > 0 && (now - closeTime) > retentionMs) {
        toArchive.push(trade);
        continue;
      }
    }

    keep.push(trade);
  }

  return { keep, toArchive };
}

/**
 * Appends and fsyncs JSONL before resolving. Any serialization, write, flush or
 * verification error rejects: retention callers must leave live trades intact.
 * Per-path serialization also prevents concurrent newline/size races.
 */
export async function appendTradesToArchiveConfirmed(
  entries: any[],
  archiveFilePath: string = ARCHIVE_FILE_PATH
): Promise<ConfirmedArchiveAppendResult> {
  if (!Array.isArray(entries) || entries.length === 0) {
    let bytes = 0;
    try { bytes = (await fs.promises.stat(archiveFilePath)).size; } catch (error: any) {
      if (error?.code !== 'ENOENT') throw error;
    }
    return { appended: 0, filePath: archiveFilePath, bytesBefore: bytes, bytesAfter: bytes };
  }

  // Serialize before queueing so circular/BigInt values fail without any write.
  const serialized = entries.map(entry => JSON.stringify(entry));
  if (serialized.some(line => typeof line !== 'string')) {
    throw new Error('TRADE_ARCHIVE_ENTRY_NOT_SERIALIZABLE');
  }
  const previous = archiveWriteChains.get(archiveFilePath) || Promise.resolve();
  let result: ConfirmedArchiveAppendResult | undefined;
  const operation = previous.then(async () => {
    const dir = path.dirname(archiveFilePath);
    await fs.promises.mkdir(dir, { recursive: true });

    let bytesBefore = 0;
    let needsLeadingNewline = false;
    try {
      const stat = await fs.promises.stat(archiveFilePath);
      bytesBefore = stat.size;
      if (stat.size > 0) {
        const fh = await fs.promises.open(archiveFilePath, 'r');
        try {
          const lastByte = Buffer.alloc(1);
          const { bytesRead } = await fh.read(lastByte, 0, 1, stat.size - 1);
          needsLeadingNewline = bytesRead === 1 && lastByte[0] !== 0x0a;
        } finally {
          await fh.close();
        }
      }
    } catch (statErr: any) {
      if (statErr?.code !== 'ENOENT') throw statErr;
    }

    const lines = serialized.join('\n') + '\n';
    const payload = needsLeadingNewline ? '\n' + lines : lines;
    await fs.promises.appendFile(archiveFilePath, payload, 'utf8');
    const handle = await fs.promises.open(archiveFilePath, 'r+');
    try { await handle.sync(); } finally { await handle.close(); }
    const bytesAfter = (await fs.promises.stat(archiveFilePath)).size;
    if (bytesAfter !== bytesBefore + Buffer.byteLength(payload, 'utf8')) {
      throw new Error('TRADE_ARCHIVE_SIZE_VERIFICATION_FAILED');
    }
    result = { appended: entries.length, filePath: archiveFilePath, bytesBefore, bytesAfter };
  });
  const tracked = operation.then(() => undefined, () => undefined);
  archiveWriteChains.set(archiveFilePath, tracked);
  try {
    await operation;
    return result!;
  } finally {
    if (archiveWriteChains.get(archiveFilePath) === tracked) archiveWriteChains.delete(archiveFilePath);
  }
}

/**
 * Legacy non-blocking writer for read-only/maintenance callers. Production
 * retention must use appendTradesToArchiveConfirmed() and await it before delete.
 */
export function appendTradesToArchive(entries: any[], archiveFilePath: string = ARCHIVE_FILE_PATH): void {
  if (!Array.isArray(entries) || entries.length === 0) return;
  void appendTradesToArchiveConfirmed(entries, archiveFilePath).catch(err => {
    console.error('[TRADE-ARCHIVE ERROR] Failed to append trades to archive:', err);
  });
}

/**
 * Read-only JSONL parser for data/trades-archive.jsonl.
 * Skips blank or malformed lines without throwing if missing or unreadable.
 */
export function readArchivedTrades(archiveFilePath: string = ARCHIVE_FILE_PATH): any[] {
  try {
    if (!archiveFilePath || !fs.existsSync(archiveFilePath)) {
      return [];
    }
    const content = fs.readFileSync(archiveFilePath, 'utf8');
    if (!content) return [];

    const parsed: any[] = [];
    const lines = content.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed);
        if (obj && typeof obj === 'object') {
          parsed.push(obj);
        }
      } catch {
        // Ignore malformed JSONL line
      }
    }
    return parsed;
  } catch (err) {
    console.warn('[TRADE-ARCHIVE WARN] Failed to read archive file:', err);
    return [];
  }
}

/**
 * Deduplicating union DB ∪ archive by trade id (live DB trades overwrite archived duplicates).
 */
export function mergeTradesWithArchive(liveTrades: any[], archivedTrades: any[]): any[] {
  const byId = new Map<string, any>();
  const withoutId: any[] = [];

  for (const t of Array.isArray(archivedTrades) ? archivedTrades : []) {
    if (!t || typeof t !== 'object') continue;
    if (typeof t.id === 'string' && t.id.length > 0) {
      byId.set(t.id, t);
    } else {
      withoutId.push(t);
    }
  }

  for (const t of Array.isArray(liveTrades) ? liveTrades : []) {
    if (!t || typeof t !== 'object') continue;
    if (typeof t.id === 'string' && t.id.length > 0) {
      byId.set(t.id, t);
    } else {
      withoutId.push(t);
    }
  }

  return [...byId.values(), ...withoutId];
}

/**
 * Returns liveTrades unchanged unless settings.evidenceUsesArchive === true,
 * in which case returns deduplicated union DB ∪ archive for Evidence Gate / Report evaluation.
 */
export function resolveEvidenceTrades(
  liveTrades: any[],
  settings: any = {},
  archiveFilePath: string = ARCHIVE_FILE_PATH
): any[] {
  const safeLive = Array.isArray(liveTrades) ? liveTrades : [];
  if (settings?.evidenceUsesArchive !== true) {
    return safeLive;
  }
  const archived = readArchivedTrades(archiveFilePath);
  return mergeTradesWithArchive(safeLive, archived);
}

