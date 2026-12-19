import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import { safeJsonParse } from '../server/utils/jsonRepair.ts';
import { sanitizeSettingsForClient } from '../server/utils/settingsSanitizer.ts';
import { readArchivedTrades, ARCHIVE_FILE_PATH } from '../server/services/tradeArchive.ts';

const SENSITIVE_KEY_PATTERN = /(apikey|apisecret|password|secret|token|webhook|email|userid|ownerid|privatekey|passphrase)/i;
const EMAIL_VALUE_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;

export function stripSensitiveFieldsDeep(input: any): any {
  if (input === null || input === undefined) return input;
  if (typeof input === 'string') {
    if (EMAIL_VALUE_PATTERN.test(input)) return '[REDACTED_EMAIL]';
    return input;
  }
  if (typeof input !== 'object') return input;
  if (Array.isArray(input)) {
    return input.map((item) => stripSensitiveFieldsDeep(item));
  }
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(input)) {
    if (SENSITIVE_KEY_PATTERN.test(k)) {
      continue;
    }
    if (k === 'user' || k === 'owner' || k === 'authorEmail') {
      continue;
    }
    out[k] = stripSensitiveFieldsDeep(v);
  }
  return out;
}

export interface ExportSanitizedStateOptions {
  rootDir?: string;
  outDir?: string;
  dbPath?: string;
  settingsPath?: string;
  archivePath?: string;
  includeArchive?: boolean;
}

export interface ExportSanitizedStateResult {
  tradesOutPath: string;
  settingsOutPath: string;
  activeTradesCount: number;
  archivedTradesCount: number;
  exportedAt: string;
}

export function exportSanitizedState(opts: ExportSanitizedStateOptions = {}): ExportSanitizedStateResult {
  const rootDir = path.resolve(opts.rootDir || process.cwd());
  const outDir = opts.outDir
    ? path.resolve(opts.outDir)
    : path.join(rootDir, 'reports', 'state_export');

  // Safe path confinement check when outDir is relative to rootDir or explicit
  if (!opts.outDir && !outDir.startsWith(rootDir + path.sep)) {
    throw new Error(`Invalid export output path outside workspace: ${outDir}`);
  }

  const dbPath = opts.dbPath ? path.resolve(opts.dbPath) : path.join(rootDir, 'database.json');
  const settingsPath = opts.settingsPath ? path.resolve(opts.settingsPath) : path.join(rootDir, 'settings.json');
  const archivePath = opts.archivePath ? path.resolve(opts.archivePath) : (opts.rootDir ? path.join(rootDir, 'data', 'trades-archive.jsonl') : ARCHIVE_FILE_PATH);

  const dbRaw = fs.existsSync(dbPath) ? fs.readFileSync(dbPath, 'utf8') : '{}';
  const dbParsed: any = safeJsonParse(dbRaw, {});
  const rawTrades = Array.isArray(dbParsed?.trades) ? dbParsed.trades : [];
  const sanitizedActiveTrades = rawTrades.map((t: any) => stripSensitiveFieldsDeep(t));

  let sanitizedArchivedTrades: any[] = [];
  if (opts.includeArchive !== false && fs.existsSync(archivePath)) {
    sanitizedArchivedTrades = readArchivedTrades(archivePath).map((t: any) => stripSensitiveFieldsDeep(t));
  }

  const settingsRaw = fs.existsSync(settingsPath) ? fs.readFileSync(settingsPath, 'utf8') : '{}';
  const settingsParsed: any = safeJsonParse(settingsRaw, {});
  const clientSafeSettings = sanitizeSettingsForClient(settingsParsed);
  const fullyStrippedSettings = stripSensitiveFieldsDeep({
    ...clientSafeSettings,
    // Strip verbose prompt bodies to keep summary concise and readable
    aiExpertTraderInstructionsLength: typeof clientSafeSettings?.aiExpertTraderInstructions === 'string'
      ? clientSafeSettings.aiExpertTraderInstructions.length
      : 0,
    aiExpertTraderInstructions: undefined
  });

  const exportedAt = new Date().toISOString();
  fs.mkdirSync(outDir, { recursive: true });

  const tradesOutPath = path.join(outDir, 'trades_sanitized.json');
  const settingsOutPath = path.join(outDir, 'settings_runtime_summary.json');

  const tradesPayload = {
    exportedAt,
    activeTradesCount: sanitizedActiveTrades.length,
    archivedTradesCount: sanitizedArchivedTrades.length,
    trades: sanitizedActiveTrades,
    archivedTrades: sanitizedArchivedTrades
  };

  const settingsPayload = {
    exportedAt,
    virtualBalance: dbParsed?.settings?.main?.virtualBalance ?? dbParsed?.virtualBalance ?? settingsParsed?.virtualBalance ?? null,
    startOfDayBalance: dbParsed?.settings?.main?.startOfDayBalance ?? settingsParsed?.startOfDayBalance ?? null,
    stateRevision: dbParsed?.stateRevision ?? settingsParsed?.stateRevision ?? null,
    settings: fullyStrippedSettings
  };

  fs.writeFileSync(tradesOutPath, JSON.stringify(tradesPayload, null, 2) + '\n', 'utf8');
  fs.writeFileSync(settingsOutPath, JSON.stringify(settingsPayload, null, 2) + '\n', 'utf8');

  return {
    tradesOutPath,
    settingsOutPath,
    activeTradesCount: sanitizedActiveTrades.length,
    archivedTradesCount: sanitizedArchivedTrades.length,
    exportedAt
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  let outDir: string | undefined;
  const outIdx = args.indexOf('--out-dir');
  if (outIdx !== -1 && args[outIdx + 1]) {
    outDir = args[outIdx + 1];
  }
  const result = exportSanitizedState({ outDir });
  console.log(JSON.stringify({ ok: true, ...result }, null, 2));
}
