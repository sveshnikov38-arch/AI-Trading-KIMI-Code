import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import type { SignalLedgerEntry, SignalLedgerStageEntry } from '../server/services/signalLedger.ts';
import type { SignalOutcomeEntry, HorizonOutcome } from '../server/services/signalOutcomeLabeler.ts';

export const BOOTSTRAP_ITERATIONS = 2000;
export const BOOTSTRAP_SEED = 'SIGNAL_LEDGER_CLUSTER_V1';
export const MIN_CLUSTERS_THRESHOLD = 30;
export const COST_TIERS_PCT = [0.16, 0.2, 0.3] as const;

const NON_REJECTION_STAGES = new Set(['opened', 'seen', 'ote_queued', 'ote_dedup', 'no_stage']);

export interface JoinedLedgerRecord {
  sig: SignalLedgerEntry;
  stages: SignalLedgerStageEntry[];
  lastStage: string;
  lastReason: string | null;
  outcome: SignalOutcomeEntry | null;
}

export interface ClusterObservation {
  clusterKey: string; // `${sym}|${YYYY-MM-DD}`
  value: number;      // net@0.20% return
}

export interface ClusterCiResult {
  lo: number;
  hi: number;
  clusters: number;
  includesZero: boolean;
}

export interface HorizonGroupMetrics {
  nWithOutcome: number;
  nClusters: number;
  insufficientData: boolean;
  dataStatusLabel: string;
  meanGrossPct: number;
  meanNet016Pct: number;
  meanNet020Pct: number;
  meanNet030Pct: number;
  positiveShareGrossPct: number;
  positiveShareNet020Pct: number;
  medianMfePct: number;
  medianMaePct: number;
  ci95Net020: ClusterCiResult;
  ciLabel: string;
}

export interface GroupSummaryRow {
  dimension: 'pattern_side' | 'score_bucket' | 'last_stage' | 'market_regime';
  groupKey: string;
  nSignals: number;
  nClustersAll: number;
  insufficientDataAll: boolean;
  dataStatusLabel: string;
  h1: HorizonGroupMetrics | null;
  h4: HorizonGroupMetrics | null;
  h24: HorizonGroupMetrics | null;
}

export interface FilterContributionRow {
  stage: string;
  scoreBucket: string;
  rejectedCount: number;
  rejectedClusters: number;
  rejectedInsufficientData: boolean;
  rejectedMeanNet020H4: number | null;
  rejectedCi95H4: ClusterCiResult | null;
  openedCountSameScore: number;
  openedClustersSameScore: number;
  openedInsufficientData: boolean;
  openedMeanNet020H4: number | null;
  openedCi95H4: ClusterCiResult | null;
}

export interface SignalLedgerReportSummary {
  generatedAtUtc: string;
  reportDateUtc: string;
  inputDir: string;
  sinceDate: string | null;
  totals: {
    ledgerFilesRead: number;
    outcomeFilesRead: number;
    totalSignals: number;
    totalStageEvents: number;
    totalOutcomes: number;
    outcomesCompleteTrue: number;
    outcomesCompleteFalse: number;
    uniqueClusters: number;
  };
  groups: GroupSummaryRow[];
  filterContributionH4: FilterContributionRow[];
}

function createMulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashString(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function round4(val: number): number {
  return Number(val.toFixed(4));
}

export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

export function utcDayFromTs(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

export function getScoreBucket(score: number): string {
  if (score >= 90) return '90+';
  if (score >= 80) return '80-89';
  if (score >= 70) return '70-79';
  return '60-69';
}

/**
 * Deterministic cluster bootstrap (cluster = symbol x UTC day), B = 2000,
 * weighted by cluster size so cluster resampling preserves observation-weighted mean.
 */
export function clusterBootstrapCI95(
  observations: ClusterObservation[],
  seedKey = BOOTSTRAP_SEED,
  iterations = BOOTSTRAP_ITERATIONS
): ClusterCiResult {
  if (observations.length === 0) {
    return { lo: 0, hi: 0, clusters: 0, includesZero: true };
  }

  const byCluster = new Map<string, { sum: number; count: number }>();
  for (const obs of observations) {
    const existing = byCluster.get(obs.clusterKey);
    if (existing) {
      existing.sum += obs.value;
      existing.count += 1;
    } else {
      byCluster.set(obs.clusterKey, { sum: obs.value, count: 1 });
    }
  }

  const clusterEntries = Array.from(byCluster.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([, stat]) => stat);

  const numClusters = clusterEntries.length;
  if (numClusters === 1) {
    const m = round4(clusterEntries[0].sum / clusterEntries[0].count);
    return { lo: m, hi: m, clusters: 1, includesZero: m <= 0 && m >= 0 };
  }

  const rng = createMulberry32(hashString(seedKey));
  const bootMeans: number[] = new Array(iterations);

  for (let b = 0; b < iterations; b++) {
    let weightedSum = 0;
    let weightedN = 0;
    for (let k = 0; k < numClusters; k++) {
      const picked = clusterEntries[Math.floor(rng() * numClusters)];
      weightedSum += picked.sum;
      weightedN += picked.count;
    }
    bootMeans[b] = weightedN > 0 ? weightedSum / weightedN : 0;
  }

  bootMeans.sort((a, b) => a - b);
  const lo = round4(bootMeans[Math.max(0, Math.floor(iterations * 0.025))]);
  const hi = round4(bootMeans[Math.min(iterations - 1, Math.floor(iterations * 0.975))]);
  const includesZero = lo <= 0 && hi >= 0;

  return { lo, hi, clusters: numClusters, includesZero };
}

function summarizeHorizon(
  records: JoinedLedgerRecord[],
  horizonKey: 'h1' | 'h4' | 'h24',
  seedPrefix: string
): HorizonGroupMetrics | null {
  const valid: Array<{ sig: SignalLedgerEntry; h: HorizonOutcome }> = [];
  for (const rec of records) {
    const h = rec.outcome ? rec.outcome[horizonKey] : null;
    if (h && Number.isFinite(h.g) && Number.isFinite(h.mfe) && Number.isFinite(h.mae)) {
      valid.push({ sig: rec.sig, h });
    }
  }

  if (valid.length === 0) return null;

  const grossVals = valid.map((x) => x.h.g);
  const net016Vals = grossVals.map((g) => g - COST_TIERS_PCT[0]);
  const net020Vals = grossVals.map((g) => g - COST_TIERS_PCT[1]);
  const net030Vals = grossVals.map((g) => g - COST_TIERS_PCT[2]);
  const mfeVals = valid.map((x) => x.h.mfe);
  const maeVals = valid.map((x) => x.h.mae);

  const n = valid.length;
  const meanGross = grossVals.reduce((a, b) => a + b, 0) / n;
  const meanNet016 = net016Vals.reduce((a, b) => a + b, 0) / n;
  const meanNet020 = net020Vals.reduce((a, b) => a + b, 0) / n;
  const meanNet030 = net030Vals.reduce((a, b) => a + b, 0) / n;

  const posGross = grossVals.filter((v) => v > 0).length;
  const posNet020 = net020Vals.filter((v) => v > 0).length;

  const observations: ClusterObservation[] = valid.map((x) => ({
    clusterKey: `${x.sig.sym}|${utcDayFromTs(x.sig.ts)}`,
    value: x.h.g - COST_TIERS_PCT[1]
  }));

  const ci = clusterBootstrapCI95(observations, `${BOOTSTRAP_SEED}_${seedPrefix}_${horizonKey}`, BOOTSTRAP_ITERATIONS);
  const insufficientData = ci.clusters < MIN_CLUSTERS_THRESHOLD;

  return {
    nWithOutcome: n,
    nClusters: ci.clusters,
    insufficientData,
    dataStatusLabel: insufficientData ? 'данных мало' : 'OK',
    meanGrossPct: round4(meanGross),
    meanNet016Pct: round4(meanNet016),
    meanNet020Pct: round4(meanNet020),
    meanNet030Pct: round4(meanNet030),
    positiveShareGrossPct: round4((posGross / n) * 100),
    positiveShareNet020Pct: round4((posNet020 / n) * 100),
    medianMfePct: round4(median(mfeVals)),
    medianMaePct: round4(median(maeVals)),
    ci95Net020: ci,
    ciLabel: ci.includesZero ? 'доверительный интервал включает 0' : 'доверительный интервал не включает 0'
  };
}

export function loadJoinedLedgerRecords(
  inputDir: string,
  sinceDate: string | null = null
): {
  records: JoinedLedgerRecord[];
  ledgerFilesRead: number;
  outcomeFilesRead: number;
  totalStageEvents: number;
  totalOutcomes: number;
  outcomesCompleteTrue: number;
  outcomesCompleteFalse: number;
} {
  const sigById = new Map<string, SignalLedgerEntry>();
  const stagesById = new Map<string, SignalLedgerStageEntry[]>();
  const outcomeById = new Map<string, SignalOutcomeEntry>();

  let ledgerFilesRead = 0;
  let outcomeFilesRead = 0;
  let totalStageEvents = 0;
  let totalOutcomes = 0;
  let outcomesCompleteTrue = 0;
  let outcomesCompleteFalse = 0;

  if (!fs.existsSync(inputDir)) {
    return {
      records: [],
      ledgerFilesRead: 0,
      outcomeFilesRead: 0,
      totalStageEvents: 0,
      totalOutcomes: 0,
      outcomesCompleteTrue: 0,
      outcomesCompleteFalse: 0
    };
  }

  const allFiles = fs.readdirSync(inputDir).sort();
  const ledgerFiles = allFiles.filter((f) => {
    const m = f.match(/^ledger-(\d{4}-\d{2}-\d{2})\.jsonl$/);
    if (!m) return false;
    return !sinceDate || m[1] >= sinceDate;
  });
  const outcomeFiles = allFiles.filter((f) => {
    const m = f.match(/^outcomes-(\d{4}-\d{2}-\d{2})\.jsonl$/);
    if (!m) return false;
    return !sinceDate || m[1] >= sinceDate;
  });

  for (const fileName of ledgerFiles) {
    ledgerFilesRead++;
    const raw = fs.readFileSync(path.join(inputDir, fileName), 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (!parsed || typeof parsed !== 'object' || typeof parsed.id !== 'string') continue;
        if (parsed.k === 'sig') {
          if (sinceDate && utcDayFromTs(Number(parsed.ts || 0)) < sinceDate) continue;
          if (!sigById.has(parsed.id)) {
            sigById.set(parsed.id, parsed as SignalLedgerEntry);
          }
        } else if (parsed.k === 'stage') {
          totalStageEvents++;
          const list = stagesById.get(parsed.id) || [];
          list.push(parsed as SignalLedgerStageEntry);
          stagesById.set(parsed.id, list);
        }
      } catch {
        // Ignore malformed JSON line
      }
    }
  }

  for (const fileName of outcomeFiles) {
    outcomeFilesRead++;
    const raw = fs.readFileSync(path.join(inputDir, fileName), 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (!parsed || parsed.k !== 'out' || typeof parsed.id !== 'string') continue;
        totalOutcomes++;
        outcomeById.set(parsed.id, parsed as SignalOutcomeEntry);
      } catch {
        // Ignore malformed JSON line
      }
    }
  }

  const records: JoinedLedgerRecord[] = [];
  for (const sig of sigById.values()) {
    const stages = [...(stagesById.get(sig.id) || [])].sort((a, b) => a.ts - b.ts);
    const last = stages.length > 0 ? stages[stages.length - 1] : null;
    const outcome = outcomeById.get(sig.id) || null;
    if (outcome) {
      if (outcome.complete) outcomesCompleteTrue++;
      else outcomesCompleteFalse++;
    }
    records.push({
      sig,
      stages,
      lastStage: last ? last.s : 'no_stage',
      lastReason: last ? last.r : null,
      outcome
    });
  }

  return {
    records,
    ledgerFilesRead,
    outcomeFilesRead,
    totalStageEvents,
    totalOutcomes,
    outcomesCompleteTrue,
    outcomesCompleteFalse
  };
}

export function buildSignalLedgerReport(params: {
  inputDir: string;
  sinceDate?: string | null;
  nowMs?: number;
}): SignalLedgerReportSummary {
  const nowMs = params.nowMs ?? Date.now();
  const sinceDate = params.sinceDate || null;
  const loaded = loadJoinedLedgerRecords(params.inputDir, sinceDate);

  const uniqueClustersAll = new Set<string>();
  for (const r of loaded.records) {
    uniqueClustersAll.add(`${r.sig.sym}|${utcDayFromTs(r.sig.ts)}`);
  }

  const groups: GroupSummaryRow[] = [];

  const buildDimGroups = (
    dimension: GroupSummaryRow['dimension'],
    keyFn: (r: JoinedLedgerRecord) => string
  ) => {
    const bucket = new Map<string, JoinedLedgerRecord[]>();
    for (const r of loaded.records) {
      const k = keyFn(r);
      const arr = bucket.get(k) || [];
      arr.push(r);
      bucket.set(k, arr);
    }

    for (const [groupKey, list] of Array.from(bucket.entries()).sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))) {
      const clusters = new Set(list.map((x) => `${x.sig.sym}|${utcDayFromTs(x.sig.ts)}`));
      const insufficientAll = clusters.size < MIN_CLUSTERS_THRESHOLD;
      groups.push({
        dimension,
        groupKey,
        nSignals: list.length,
        nClustersAll: clusters.size,
        insufficientDataAll: insufficientAll,
        dataStatusLabel: insufficientAll ? 'данных мало' : 'OK',
        h1: summarizeHorizon(list, 'h1', `${dimension}:${groupKey}`),
        h4: summarizeHorizon(list, 'h4', `${dimension}:${groupKey}`),
        h24: summarizeHorizon(list, 'h24', `${dimension}:${groupKey}`)
      });
    }
  };

  buildDimGroups('pattern_side', (r) => `${r.sig.pat} × ${r.sig.side}`);
  buildDimGroups('score_bucket', (r) => getScoreBucket(r.sig.score));
  buildDimGroups('last_stage', (r) => r.lastStage);
  buildDimGroups('market_regime', (r) => r.sig.reg || 'UNKNOWN');

  // Filter contribution table (4h horizon, within score bucket, paired with opened in same score bucket)
  const openedByScore = new Map<string, JoinedLedgerRecord[]>();
  const rejectedByStageScore = new Map<string, JoinedLedgerRecord[]>();

  for (const r of loaded.records) {
    const bucket = getScoreBucket(r.sig.score);
    if (r.lastStage === 'opened') {
      const arr = openedByScore.get(bucket) || [];
      arr.push(r);
      openedByScore.set(bucket, arr);
    } else if (!NON_REJECTION_STAGES.has(r.lastStage)) {
      const key = `${r.lastStage}|||${bucket}`;
      const arr = rejectedByStageScore.get(key) || [];
      arr.push(r);
      rejectedByStageScore.set(key, arr);
    }
  }

  const filterContributionH4: FilterContributionRow[] = [];
  for (const [key, rejList] of Array.from(rejectedByStageScore.entries()).sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))) {
    const [stage, scoreBucket] = key.split('|||');
    const rejH4 = summarizeHorizon(rejList, 'h4', `filter:${stage}:${scoreBucket}`);
    const rejClusters = new Set(rejList.map((x) => `${x.sig.sym}|${utcDayFromTs(x.sig.ts)}`)).size;

    const openedList = openedByScore.get(scoreBucket) || [];
    const openedH4 = summarizeHorizon(openedList, 'h4', `opened:${scoreBucket}`);
    const openedClusters = new Set(openedList.map((x) => `${x.sig.sym}|${utcDayFromTs(x.sig.ts)}`)).size;

    filterContributionH4.push({
      stage,
      scoreBucket,
      rejectedCount: rejList.length,
      rejectedClusters: rejH4 ? rejH4.nClusters : rejClusters,
      rejectedInsufficientData: rejH4 ? rejH4.insufficientData : rejClusters < MIN_CLUSTERS_THRESHOLD,
      rejectedMeanNet020H4: rejH4 ? rejH4.meanNet020Pct : null,
      rejectedCi95H4: rejH4 ? rejH4.ci95Net020 : null,
      openedCountSameScore: openedList.length,
      openedClustersSameScore: openedH4 ? openedH4.nClusters : openedClusters,
      openedInsufficientData: openedH4 ? openedH4.insufficientData : openedClusters < MIN_CLUSTERS_THRESHOLD,
      openedMeanNet020H4: openedH4 ? openedH4.meanNet020Pct : null,
      openedCi95H4: openedH4 ? openedH4.ci95Net020 : null
    });
  }

  const nowDateUtc = new Date(nowMs).toISOString().slice(0, 10);
  const relInputDir = path.relative(process.cwd(), path.resolve(params.inputDir)).replace(/\\/g, '/');
  const displayInputDir =
    relInputDir === ''
      ? '.'
      : !relInputDir.startsWith('..') && !path.isAbsolute(relInputDir)
        ? relInputDir
        : params.inputDir;

  return {
    generatedAtUtc: new Date(nowMs).toISOString(),
    reportDateUtc: nowDateUtc,
    inputDir: displayInputDir,
    sinceDate,
    totals: {
      ledgerFilesRead: loaded.ledgerFilesRead,
      outcomeFilesRead: loaded.outcomeFilesRead,
      totalSignals: loaded.records.length,
      totalStageEvents: loaded.totalStageEvents,
      totalOutcomes: loaded.totalOutcomes,
      outcomesCompleteTrue: loaded.outcomesCompleteTrue,
      outcomesCompleteFalse: loaded.outcomesCompleteFalse,
      uniqueClusters: uniqueClustersAll.size
    },
    groups,
    filterContributionH4
  };
}

function fmtSigned(v: number | null | undefined, digits = 3): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return `${v >= 0 ? '+' : ''}${v.toFixed(digits)}%`;
}

function fmtCi(ci: ClusterCiResult | null | undefined): string {
  if (!ci || ci.clusters === 0) return '—';
  const lo = `${ci.lo >= 0 ? '+' : ''}${ci.lo.toFixed(3)}%`;
  const hi = `${ci.hi >= 0 ? '+' : ''}${ci.hi.toFixed(3)}%`;
  const label = ci.includesZero ? 'доверительный интервал включает 0' : 'доверительный интервал не включает 0';
  return `[${lo}; ${hi}] (${label})`;
}

export function formatSignalLedgerMarkdown(summary: SignalLedgerReportSummary): string {
  const lines: string[] = [];
  lines.push(`# Сводка журнала сигналов и разметки исходов (${summary.reportDateUtc} UTC)`);
  lines.push('');
  lines.push(`- **Сформировано (UTC):** ${summary.generatedAtUtc}`);
  lines.push(`- **Каталог журнала:** \`${summary.inputDir}\`${summary.sinceDate ? ` (с \`${summary.sinceDate}\`)` : ''}`);
  lines.push(`- **Файлов журнала / исходов:** ${summary.totals.ledgerFilesRead} / ${summary.totals.outcomeFilesRead}`);
  lines.push(`- **Записей сигналов (\`k="sig"\`):** ${summary.totals.totalSignals} (уникальных кластеров символ×день UTC: ${summary.totals.uniqueClusters})`);
  lines.push(`- **Событий воронки (\`k="stage"\`):** ${summary.totals.totalStageEvents}`);
  lines.push(`- **Размеченных исходов (\`k="out"\`):** ${summary.totals.totalOutcomes} (\`complete:true\`: ${summary.totals.outcomesCompleteTrue}, \`complete:false\`: ${summary.totals.outcomesCompleteFalse})`);
  lines.push('');
  lines.push('> Ограничение: группы с `nКластеров < 30` помечены «данных мало»; выводы по таким группам не делаются. Средние значения и доверительные интервалы отражают только наблюдаемую выборку за указанный период без экстраполяции.');
  lines.push('');

  if (summary.totals.totalSignals === 0 || (summary.totals.outcomesCompleteTrue === 0 && summary.totals.outcomesCompleteFalse === 0)) {
    lines.push('## Статус накопления данных');
    lines.push('');
    lines.push(
      summary.totals.totalSignals === 0
        ? 'Журнал сигналов пока пуст (записей `sig` не найдено). После накопления сигналов и прохождения окна 24 ч + 10 мин запустите отчёт повторно.'
        : 'Сигналы зафиксированы, но размеченных исходов за горизонты 1 ч / 4 ч / 24 ч ещё нет (приложение работало менее 24 ч или разметка ещё не запускалась).'
    );
    lines.push('');
  }

  const dimTitles: Record<GroupSummaryRow['dimension'], string> = {
    pattern_side: 'Группы: паттерн × сторона',
    score_bucket: 'Группы: интервал score',
    last_stage: 'Группы: последняя стадия воронки',
    market_regime: 'Группы: режим рынка'
  };

  for (const dim of ['pattern_side', 'score_bucket', 'last_stage', 'market_regime'] as const) {
    lines.push(`## ${dimTitles[dim]}`);
    lines.push('');
    const rows = summary.groups.filter((g) => g.dimension === dim);
    if (rows.length === 0) {
      lines.push('Нет записей.');
      lines.push('');
      continue;
    }

    lines.push('| Группа | n | nКластеров | Статус | Горизонт | nИсх | Валовая | Чистая@0.16% | Чистая@0.20% | Чистая@0.30% | Доля >0 (@0.20%) | Мед. MFE / MAE | 95% ДИ (чистая@0.20%, кластеры) |');
    lines.push('| :--- | ---: | ---: | :--- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- | :--- |');

    for (const r of rows) {
      let printed = false;
      for (const hKey of ['h1', 'h4', 'h24'] as const) {
        const hm = r[hKey];
        if (!hm) continue;
        printed = true;
        const hLabel = hKey === 'h1' ? '1ч' : hKey === 'h4' ? '4ч' : '24ч';
        lines.push(
          `| ${r.groupKey} | ${r.nSignals} | ${hm.nClusters} | ${hm.dataStatusLabel} | ${hLabel} | ${hm.nWithOutcome} | ` +
          `${fmtSigned(hm.meanGrossPct)} | ${fmtSigned(hm.meanNet016Pct)} | ${fmtSigned(hm.meanNet020Pct)} | ${fmtSigned(hm.meanNet030Pct)} | ` +
          `${hm.positiveShareNet020Pct.toFixed(1)}% | ${fmtSigned(hm.medianMfePct)} / ${fmtSigned(hm.medianMaePct)} | ${fmtCi(hm.ci95Net020)} |`
        );
      }
      if (!printed) {
        lines.push(`| ${r.groupKey} | ${r.nSignals} | ${r.nClustersAll} | ${r.dataStatusLabel} | — | 0 | — | — | — | — | — | — | — |`);
      }
    }
    lines.push('');
  }

  lines.push('## Вклад фильтров (горизонт 4 ч, чистая@0.20%)');
  lines.push('');
  lines.push('Сравнивать можно только внутри одного интервала `score`; положительная средняя у отклонённых — гипотеза «фильтр отсекает полезное», которую нельзя применять без проверки на новых данных; пороги и правила автоматически из отчёта не выводить.');
  lines.push('');

  if (summary.filterContributionH4.length === 0) {
    lines.push('Данных по отклонённым сигналам с известным исходом пока недостаточно.');
  } else {
    lines.push('| Стадия отклонения | Интервал score | n откл. | Кластеры откл. | Статус откл. | Средняя чистая доходность группы (откл., 4ч@0.20%) | 95% ДИ откл. | n opened (тот же score) | Кластеры opened | Статус opened | Средняя чистая доходность группы (opened, 4ч@0.20%) | 95% ДИ opened |');
    lines.push('| :--- | :---: | ---: | ---: | :--- | ---: | :--- | ---: | ---: | :--- | ---: | :--- |');
    for (const row of summary.filterContributionH4) {
      lines.push(
        `| ${row.stage} | ${row.scoreBucket} | ${row.rejectedCount} | ${row.rejectedClusters} | ${row.rejectedInsufficientData ? 'данных мало' : 'OK'} | ` +
        `${fmtSigned(row.rejectedMeanNet020H4)} | ${fmtCi(row.rejectedCi95H4)} | ${row.openedCountSameScore} | ${row.openedClustersSameScore} | ` +
        `${row.openedInsufficientData ? 'данных мало' : 'OK'} | ${fmtSigned(row.openedMeanNet020H4)} | ${fmtCi(row.openedCi95H4)} |`
      );
    }
  }
  lines.push('');

  return lines.join('\n');
}

export function writeSignalLedgerReport(params: {
  inputDir: string;
  outDir: string;
  sinceDate?: string | null;
  nowMs?: number;
}): { jsonPath: string; mdPath: string; summary: SignalLedgerReportSummary } {
  const summary = buildSignalLedgerReport({
    inputDir: params.inputDir,
    sinceDate: params.sinceDate,
    nowMs: params.nowMs
  });

  if (!fs.existsSync(params.outDir)) {
    fs.mkdirSync(params.outDir, { recursive: true });
  }

  const jsonPath = path.join(params.outDir, `report_${summary.reportDateUtc}.json`);
  const mdPath = path.join(params.outDir, `report_${summary.reportDateUtc}.md`);
  const mdText = formatSignalLedgerMarkdown(summary);

  fs.writeFileSync(jsonPath, JSON.stringify(summary, null, 2) + '\n', 'utf8');
  fs.writeFileSync(mdPath, mdText, 'utf8');

  return { jsonPath, mdPath, summary };
}

function parseCliArgs(argv: string[]): { dir: string; since: string | null; out: string } {
  let dir = path.resolve(process.cwd(), 'data', 'signal_ledger');
  let out = path.resolve(process.cwd(), 'reports', 'signal_ledger');
  let since: string | null = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dir' && argv[i + 1]) {
      dir = path.resolve(argv[++i]);
    } else if (arg.startsWith('--dir=')) {
      dir = path.resolve(arg.slice('--dir='.length));
    } else if (arg === '--since' && argv[i + 1]) {
      since = argv[++i];
    } else if (arg.startsWith('--since=')) {
      since = arg.slice('--since='.length);
    } else if (arg === '--out' && argv[i + 1]) {
      out = path.resolve(argv[++i]);
    } else if (arg.startsWith('--out=')) {
      out = path.resolve(arg.slice('--out='.length));
    }
  }

  return { dir, since, out };
}

const isDirectRun =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectRun) {
  const args = parseCliArgs(process.argv.slice(2));
  const { jsonPath, mdPath, summary } = writeSignalLedgerReport({
    inputDir: args.dir,
    outDir: args.out,
    sinceDate: args.since
  });
  console.log(
    `[LEDGER REPORT] signals=${summary.totals.totalSignals}, stages=${summary.totals.totalStageEvents}, outcomes=${summary.totals.totalOutcomes} (complete=${summary.totals.outcomesCompleteTrue})`
  );
  console.log(`JSON: ${path.relative(process.cwd(), jsonPath)}`);
  console.log(`MD:   ${path.relative(process.cwd(), mdPath)}`);
}
