import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';

export interface AppendRecoveredOptions {
  recoveredPath?: string;
  archivePath?: string;
  backupDir?: string;
  write?: boolean;
  nowTs?: number;
}

export interface AppendRecoveredResult {
  dryRun: boolean;
  recoveredPath: string;
  archivePath: string;
  backupPath: string | null;
  archiveLinesBefore: number;
  archiveUniqueBefore: number;
  recoveredCount: number;
  addedCount: number;
  alreadyPresentCount: number;
  archiveLinesAfter: number;
  archiveUniqueAfter: number;
  addedIds: string[];
}

function parseJsonlFile(filePath: string): { records: any[]; totalNonEmptyLines: number } {
  if (!fs.existsSync(filePath)) {
    return { records: [], totalNonEmptyLines: 0 };
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  const lines = raw.split(/\r?\n/);
  const records: any[] = [];
  let totalNonEmptyLines = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    totalNonEmptyLines++;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object') {
        records.push(obj);
      }
    } catch {
      // Skip malformed line cleanly
    }
  }
  return { records, totalNonEmptyLines };
}

function getChronoTimestamp(t: any): number {
  const candidates = [t?.closeTime, t?.closedAt, t?.openTime, t?.createdAt];
  for (const c of candidates) {
    if (typeof c === 'number' && Number.isFinite(c) && c > 0) return c;
    if (typeof c === 'string' && c.length > 0) {
      const parsed = Date.parse(c);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return 0;
}

export function appendRecoveredToArchive(opts: AppendRecoveredOptions = {}): AppendRecoveredResult {
  const rootDir = process.cwd();
  const recoveredPath = path.resolve(opts.recoveredPath || path.join(rootDir, 'data', 'recovered', 'recovered_2026-11-16.jsonl'));
  const archivePath = path.resolve(opts.archivePath || path.join(rootDir, 'data', 'trades-archive.jsonl'));
  const backupDir = path.resolve(opts.backupDir || path.join(rootDir, 'data', 'backups'));
  const write = opts.write === true;
  const nowTs = opts.nowTs ?? Date.now();

  const recoveredParsed = parseJsonlFile(recoveredPath);
  const archiveParsed = parseJsonlFile(archivePath);

  const byId = new Map<string, any>();
  const withoutId: any[] = [];

  for (const rec of archiveParsed.records) {
    if (typeof rec.id === 'string' && rec.id.length > 0) {
      if (!byId.has(rec.id)) {
        byId.set(rec.id, rec);
      }
    } else {
      withoutId.push(rec);
    }
  }

  const archiveUniqueBefore = byId.size + withoutId.length;
  const addedIds: string[] = [];
  let alreadyPresentCount = 0;

  for (const rec of recoveredParsed.records) {
    const tagged = {
      ...rec,
      legacyCohort: true,
      source: 'recovered'
    };

    if (typeof tagged.id === 'string' && tagged.id.length > 0) {
      if (byId.has(tagged.id)) {
        alreadyPresentCount++;
      } else {
        byId.set(tagged.id, tagged);
        addedIds.push(tagged.id);
      }
    } else {
      withoutId.push(tagged);
    }
  }

  const merged = [...byId.values(), ...withoutId];
  merged.sort((a, b) => getChronoTimestamp(a) - getChronoTimestamp(b));

  let backupPath: string | null = null;
  if (write) {
    const archiveDir = path.dirname(archivePath);
    fs.mkdirSync(archiveDir, { recursive: true });

    if (fs.existsSync(archivePath)) {
      fs.mkdirSync(backupDir, { recursive: true });
      const tsLabel = new Date(nowTs).toISOString().replace(/[:.]/g, '-');
      backupPath = path.join(backupDir, `trades-archive.jsonl.bak_${tsLabel}`);
      fs.copyFileSync(archivePath, backupPath);
    }

    const serialized = merged.map((r) => JSON.stringify(r)).join('\n') + (merged.length > 0 ? '\n' : '');
    const tmpPath = path.join(archiveDir, `.trades-archive.jsonl.tmp_${process.pid}_${nowTs}`);
    fs.writeFileSync(tmpPath, serialized, 'utf8');
    fs.renameSync(tmpPath, archivePath);
  }

  return {
    dryRun: !write,
    recoveredPath,
    archivePath,
    backupPath,
    archiveLinesBefore: archiveParsed.totalNonEmptyLines,
    archiveUniqueBefore,
    recoveredCount: recoveredParsed.records.length,
    addedCount: addedIds.length,
    alreadyPresentCount,
    archiveLinesAfter: merged.length,
    archiveUniqueAfter: byId.size + withoutId.length,
    addedIds
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const write = args.includes('--write');
  let recoveredPath: string | undefined;
  const recIdx = args.indexOf('--recovered');
  if (recIdx !== -1 && args[recIdx + 1]) {
    recoveredPath = args[recIdx + 1];
  } else {
    const eqArg = args.find(a => a.startsWith('--recovered='));
    if (eqArg) recoveredPath = eqArg.slice('--recovered='.length);
  }
  const res = appendRecoveredToArchive({ write, recoveredPath });
  console.log(JSON.stringify(res, null, 2));
}
