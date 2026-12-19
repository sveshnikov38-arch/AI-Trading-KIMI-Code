import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

interface ManifestFile {
  month: string;
  file: string;
  lines: number;
  bars: number;
  sha256: string;
}

interface ManifestCoin {
  coin: string;
  barCount: number;
  missingBars: number;
  files: ManifestFile[];
}

interface ProbeFailure {
  coin: string;
  file?: string;
  reason: string;
}

const root = process.cwd();
const historyRoot = path.join(root, 'data', 'weex_history');
const manifest = JSON.parse(fs.readFileSync(path.join(historyRoot, 'manifest.json'), 'utf8'));
const failures: ProbeFailure[] = [];
let checkedFiles = 0;
let checkedBars = 0;
let invalidRows = 0;
let duplicateTimestamps = 0;
let nonMonotonicRows = 0;
let missingBars = 0;

function sha256(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

for (const coin of Object.values<ManifestCoin>(manifest.coins || {})) {
  for (const file of coin.files || []) {
    const absolutePath = path.join(historyRoot, file.file);
    if (!fs.existsSync(absolutePath)) {
      failures.push({ coin: coin.coin, file: file.file, reason: 'FILE_MISSING' });
      continue;
    }
    checkedFiles++;
    const content = fs.readFileSync(absolutePath, 'utf8');
    const rows = content.split(/\r?\n/).filter(line => line.trim());
    if (rows.length !== file.lines) failures.push({ coin: coin.coin, file: file.file, reason: `LINES_MISMATCH:${rows.length}!=${file.lines}` });
    if (sha256(absolutePath) !== file.sha256) failures.push({ coin: coin.coin, file: file.file, reason: 'SHA256_MISMATCH' });

    let previousTs = 0;
    let fileBars = 0;
    for (const row of rows.slice(1)) {
      const cells = row.split(',');
      const timestamp = Number(cells[0]);
      const ohlc = cells.slice(1, 5).map(Number);
      if (!Number.isFinite(timestamp) || timestamp <= 0 || ohlc.some(value => !Number.isFinite(value) || value <= 0)) {
        invalidRows++;
        continue;
      }
      fileBars++;
      checkedBars++;
      if (timestamp === previousTs) duplicateTimestamps++;
      else if (timestamp < previousTs) nonMonotonicRows++;
      else if (previousTs > 0) {
        const missing = Math.max(0, Math.round((timestamp - previousTs) / 900000) - 1);
        missingBars += missing;
      }
      previousTs = timestamp;
    }
    if (fileBars !== file.bars) failures.push({ coin: coin.coin, file: file.file, reason: `BARS_MISMATCH:${fileBars}!=${file.bars}` });
  }
}

if (invalidRows > 0) failures.push({ coin: '*', reason: `INVALID_ROWS:${invalidRows}` });
if (duplicateTimestamps > 0) failures.push({ coin: '*', reason: `DUPLICATE_TIMESTAMPS:${duplicateTimestamps}` });
if (nonMonotonicRows > 0) failures.push({ coin: '*', reason: `NON_MONOTONIC_ROWS:${nonMonotonicRows}` });

const report = {
  source: 'weex',
  generatedAt: new Date().toISOString(),
  status: failures.length === 0 ? 'PASS' : 'FAIL',
  checkedCoins: Object.keys(manifest.coins || {}).length,
  checkedFiles,
  checkedBars,
  invalidRows,
  duplicateTimestamps,
  nonMonotonicRows,
  missingBars,
  failures
};

if (process.argv.includes('--write')) {
  const outputPath = path.join(root, 'reports', 'weex_history_probe.json');
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(`WEEX history probe: ${report.status}; report=${outputPath}`);
} else {
  console.log(JSON.stringify(report, null, 2));
}
if (failures.length > 0) process.exitCode = 1;
