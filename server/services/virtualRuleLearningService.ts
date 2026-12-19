import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { cellKeys, isCleanLearningTrade } from './learningCells.ts';
import {
  buildStrategyValidationReport,
  type ValidationCohort,
  type ValidationMetrics
} from './strategyValidationAnalytics.ts';

export const VIRTUAL_RULE_LEARNING_SCHEMA_VERSION = 1 as const;

export interface VirtualLearningSample {
  id: string;
  closeTime: number;
  pnl: number;
  initialAmount: number;
  market: 'PAPER';
  dataOrigin: 'PAPER';
  status: 'CLOSED';
  isReal: false;
  configVersion: string;
  costModelVersion: number | null;
  exitLogicVersion: number | null;
  cellKey: string;
  pattern: string;
  side: string;
  marketRegime: string;
}

export interface VersionedRuleCandidate {
  id: string;
  agent: string;
  category: 'strategy';
  title: string;
  description: string;
  text: string;
  lifecycleStatus: 'CANDIDATE' | 'SUPERSEDED';
  status: 'CANDIDATE' | 'SUPERSEDED';
  validationStatus: 'PASSED_CANDIDATE_GATES';
  source: 'DETERMINISTIC_PAPER_WALK_FORWARD';
  isArchived: false;
  ruleFamilyId: string;
  ruleVersion: number;
  parentRuleId?: string;
  supersedesRuleId?: string;
  createdAt: number;
  updatedAt: number;
  successRate: number;
  winRate: number;
  tradesCount: number;
  usageCount: 0;
  evidenceSignature: string;
  evidence: {
    cohortKey: string;
    market: 'PAPER';
    configVersion: string;
    costModelVersion: number | null;
    exitLogicVersion: number | null;
    cellKey: string;
    pattern: string;
    side: string;
    marketRegime: string;
    direction: 'POSITIVE' | 'NEGATIVE';
    sampleSize: number;
    firstCloseTime: number;
    lastCloseTime: number;
    outOfSample: ValidationMetrics;
    walkForward: {
      method: 'ANCHORED_EXPANDING_WINDOW';
      performsOptimization: false;
      folds: ValidationCohort['walkForward']['folds'];
      positiveTestFolds: number;
      negativeTestFolds: number;
    };
    isStrictIndependentOos: false;
    netPnlAlreadyIncludesRecordedCosts: true;
    additionalCostDeduction: false;
    activation: 'MANUAL_ONLY';
  };
}

export interface VirtualRuleLearningRunStats {
  inputTrades: number;
  duplicateTradeIds: number;
  eligiblePaperTrades: number;
  newSamples: number;
  updatedSamples: number;
  excludedRealTrades: number;
  excludedNotClosed: number;
  excludedMissingNet: number;
  excludedMissingCloseTime: number;
  excludedMissingMargin: number;
  excludedUnclean: number;
  journalSamples: number;
  evaluatedGroups: number;
  createdCandidates: number;
  skippedDueToLock: boolean;
}

export interface VirtualRuleLearningState {
  schemaVersion: typeof VIRTUAL_RULE_LEARNING_SCHEMA_VERSION;
  updatedAt: number | null;
  lastRunAt: number | null;
  samples: VirtualLearningSample[];
  candidates: VersionedRuleCandidate[];
  lastRun: VirtualRuleLearningRunStats | null;
}

export interface VirtualRuleLearningOptions {
  nowTs?: number;
  minTrainTrades?: number;
  minTestTrades?: number;
  minOutOfSampleTrades?: number;
  bootstrapIterations?: number;
}

function emptyRunStats(): VirtualRuleLearningRunStats {
  return {
    inputTrades: 0,
    duplicateTradeIds: 0,
    eligiblePaperTrades: 0,
    newSamples: 0,
    updatedSamples: 0,
    excludedRealTrades: 0,
    excludedNotClosed: 0,
    excludedMissingNet: 0,
    excludedMissingCloseTime: 0,
    excludedMissingMargin: 0,
    excludedUnclean: 0,
    journalSamples: 0,
    evaluatedGroups: 0,
    createdCandidates: 0,
    skippedDueToLock: false
  };
}

export function createEmptyVirtualRuleLearningState(): VirtualRuleLearningState {
  return {
    schemaVersion: VIRTUAL_RULE_LEARNING_SCHEMA_VERSION,
    updatedAt: null,
    lastRunAt: null,
    samples: [],
    candidates: [],
    lastRun: null
  };
}

function normalizeState(value: unknown): VirtualRuleLearningState {
  if (!value || typeof value !== 'object') return createEmptyVirtualRuleLearningState();
  const candidate = value as Partial<VirtualRuleLearningState>;
  if (candidate.schemaVersion !== VIRTUAL_RULE_LEARNING_SCHEMA_VERSION) {
    return createEmptyVirtualRuleLearningState();
  }
  return {
    schemaVersion: VIRTUAL_RULE_LEARNING_SCHEMA_VERSION,
    updatedAt: typeof candidate.updatedAt === 'number' ? candidate.updatedAt : null,
    lastRunAt: typeof candidate.lastRunAt === 'number' ? candidate.lastRunAt : null,
    samples: Array.isArray(candidate.samples) ? candidate.samples : [],
    candidates: Array.isArray(candidate.candidates) ? candidate.candidates : [],
    lastRun: candidate.lastRun && typeof candidate.lastRun === 'object' ? candidate.lastRun : null
  };
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function closeTimestamp(value: unknown): number | null {
  const numeric = finiteNumber(value);
  if (numeric !== null && numeric > 0) return numeric;
  if (typeof value === 'string' && value.trim()) {
    const asNumber = Number(value);
    if (Number.isFinite(asNumber) && asNumber > 0) return asNumber;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function positiveVersion(value: unknown): number | null {
  const parsed = finiteNumber(value);
  return parsed !== null && parsed >= 1 ? Math.floor(parsed) : null;
}

function isRealTrade(trade: any): boolean {
  const origin = String(trade?.dataOrigin || '').toUpperCase();
  return trade?.isReal === true ||
    String(trade?.market || '').toUpperCase() === 'REAL' ||
    String(trade?.mode || '').toUpperCase() === 'REAL' ||
    origin === 'LIVE' ||
    origin === 'LIVE_WEEX';
}

export function isClosedPaperTradeForLearning(trade: any): boolean {
  return !isRealTrade(trade) && String(trade?.status || '').toUpperCase() === 'CLOSED';
}

function toSample(trade: any, stats: VirtualRuleLearningRunStats): VirtualLearningSample | null {
  if (isRealTrade(trade)) {
    stats.excludedRealTrades++;
    return null;
  }
  if (String(trade?.status || '').toUpperCase() !== 'CLOSED') {
    stats.excludedNotClosed++;
    return null;
  }
  const pnl = finiteNumber(trade?.pnl);
  if (pnl === null) {
    stats.excludedMissingNet++;
    return null;
  }
  const closeTime = closeTimestamp(trade?.closeTime ?? trade?.closedAt);
  if (closeTime === null) {
    stats.excludedMissingCloseTime++;
    return null;
  }
  const initialAmount = finiteNumber(trade?.initialAmount) ?? finiteNumber(trade?.amount);
  if (initialAmount === null || initialAmount <= 0) {
    stats.excludedMissingMargin++;
    return null;
  }
  if (!isCleanLearningTrade(trade)) {
    stats.excludedUnclean++;
    return null;
  }

  const keys = cellKeys(trade);
  const [pattern, side, marketRegime] = keys.fine.split('|');
  stats.eligiblePaperTrades++;
  return {
    id: String(trade.id),
    closeTime,
    pnl,
    initialAmount,
    market: 'PAPER',
    dataOrigin: 'PAPER',
    status: 'CLOSED',
    isReal: false,
    configVersion: typeof trade.configVersion === 'string' && trade.configVersion.trim()
      ? trade.configVersion.trim()
      : 'UNVERSIONED',
    costModelVersion: positiveVersion(trade.costModelVersion),
    exitLogicVersion: positiveVersion(trade.exitLogicVersion),
    cellKey: keys.fine,
    pattern: pattern || 'UNKNOWN',
    side: side || 'UNKNOWN',
    marketRegime: marketRegime || 'NEUTRAL'
  };
}

function sampleFingerprint(sample: VirtualLearningSample): string {
  return JSON.stringify(sample);
}

function sampleAsValidationTrade(sample: VirtualLearningSample): any {
  return {
    id: sample.id,
    status: 'CLOSED',
    closeTime: sample.closeTime,
    pnl: sample.pnl,
    initialAmount: sample.initialAmount,
    isReal: false,
    dataOrigin: 'PAPER',
    configVersion: sample.configVersion,
    costModelVersion: sample.costModelVersion,
    exitLogicVersion: sample.exitLogicVersion
  };
}

function cohortKey(sample: VirtualLearningSample): string {
  return `PAPER|${sample.configVersion}|cost:${sample.costModelVersion ?? 'UNVERSIONED'}|exit:${sample.exitLogicVersion ?? 'UNVERSIONED'}`;
}

function hash(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function resolveCandidateDirection(
  cohort: ValidationCohort,
  minOutOfSampleTrades: number
): { direction: 'POSITIVE' | 'NEGATIVE'; metrics: ValidationMetrics } | null {
  const walkForward = cohort.walkForward;
  if (walkForward.status !== 'COMPUTED' || walkForward.folds.length < 2) return null;
  const metrics = cohort.verdictBasis === 'WALK_FORWARD_STITCHED_OOS'
    ? walkForward.stitchedOutOfSample
    : cohort.chronologicalHoldout.outOfSample;
  if (!metrics || metrics.sampleSize < minOutOfSampleTrades || !metrics.expectancyCI95) return null;

  const majority = Math.floor(walkForward.folds.length / 2) + 1;
  if (
    metrics.expectancyUsd > 0 &&
    metrics.expectancyCI95.low > 0 &&
    walkForward.positiveTestFolds >= majority
  ) {
    return { direction: 'POSITIVE', metrics };
  }
  if (
    metrics.expectancyUsd < 0 &&
    metrics.expectancyCI95.high < 0 &&
    walkForward.negativeTestFolds >= majority
  ) {
    return { direction: 'NEGATIVE', metrics };
  }
  return null;
}

function buildCandidate(
  groupKey: string,
  samples: VirtualLearningSample[],
  cohort: ValidationCohort,
  direction: 'POSITIVE' | 'NEGATIVE',
  outOfSample: ValidationMetrics,
  previousVersions: VersionedRuleCandidate[],
  nowTs: number
): { candidate: VersionedRuleCandidate; supersededIds: string[] } | null {
  const sample = samples[0];
  const familyId = `paper_family_${hash(`${groupKey}|${direction}`).slice(0, 20)}`;
  const evidenceSignature = hash(JSON.stringify({
    groupKey,
    direction,
    samples: samples.map(item => [item.id, item.closeTime, item.pnl, item.configVersion, item.costModelVersion, item.exitLogicVersion])
  }));
  if (previousVersions.some(rule => rule.ruleFamilyId === familyId && rule.evidenceSignature === evidenceSignature)) {
    return null;
  }

  const familyVersions = previousVersions
    .filter(rule => rule.ruleFamilyId === familyId)
    .sort((a, b) => b.ruleVersion - a.ruleVersion || b.updatedAt - a.updatedAt);
  const previous = familyVersions[0];
  const ruleVersion = previous ? previous.ruleVersion + 1 : 1;
  const id = `paper_rule_${hash(`${familyId}|${ruleVersion}|${evidenceSignature}`).slice(0, 24)}`;
  const directionText = direction === 'POSITIVE' ? 'положительное' : 'отрицательное';
  const text = `[PAPER OOS | ${sample.cellKey}] Кандидат: ${directionText} чистое ожидание подтверждено на хронологических проверочных окнах. Не активировано.`;
  const candidate: VersionedRuleCandidate = {
    id,
    agent: sample.side === 'LONG' ? 'LONG_SCANNER' : 'SCANNER',
    category: 'strategy',
    title: `PAPER OOS: ${sample.cellKey}`,
    description: text,
    text,
    lifecycleStatus: 'CANDIDATE',
    status: 'CANDIDATE',
    validationStatus: 'PASSED_CANDIDATE_GATES',
    source: 'DETERMINISTIC_PAPER_WALK_FORWARD',
    isArchived: false,
    ruleFamilyId: familyId,
    ruleVersion,
    parentRuleId: previous?.id,
    supersedesRuleId: previous?.id,
    createdAt: nowTs,
    updatedAt: nowTs,
    successRate: outOfSample.sampleSize > 0 ? outOfSample.wins / outOfSample.sampleSize : 0,
    winRate: outOfSample.sampleSize > 0 ? Number(((outOfSample.wins / outOfSample.sampleSize) * 100).toFixed(4)) : 0,
    tradesCount: outOfSample.sampleSize,
    usageCount: 0,
    evidenceSignature,
    evidence: {
      cohortKey: cohort.key,
      market: 'PAPER',
      configVersion: sample.configVersion,
      costModelVersion: sample.costModelVersion,
      exitLogicVersion: sample.exitLogicVersion,
      cellKey: sample.cellKey,
      pattern: sample.pattern,
      side: sample.side,
      marketRegime: sample.marketRegime,
      direction,
      sampleSize: samples.length,
      firstCloseTime: samples[0].closeTime,
      lastCloseTime: samples[samples.length - 1].closeTime,
      outOfSample,
      walkForward: {
        method: 'ANCHORED_EXPANDING_WINDOW',
        performsOptimization: false,
        folds: cohort.walkForward.folds,
        positiveTestFolds: cohort.walkForward.positiveTestFolds,
        negativeTestFolds: cohort.walkForward.negativeTestFolds
      },
      isStrictIndependentOos: false,
      netPnlAlreadyIncludesRecordedCosts: true,
      additionalCostDeduction: false,
      activation: 'MANUAL_ONLY'
    }
  };
  return {
    candidate,
    supersededIds: previous ? [previous.id] : []
  };
}

export function runVirtualRuleLearning(
  trades: any[],
  persistedState?: VirtualRuleLearningState,
  options: VirtualRuleLearningOptions = {}
): { state: VirtualRuleLearningState; result: VirtualRuleLearningRunStats } {
  const previous = normalizeState(persistedState);
  const stats = emptyRunStats();
  const input = Array.isArray(trades) ? trades : [];
  stats.inputTrades = input.length;

  const deduplicated = new Map<string, any>();
  for (const trade of input) {
    if (!trade || typeof trade.id !== 'string' || !trade.id.trim()) {
      stats.excludedUnclean++;
      continue;
    }
    const id = trade.id.trim();
    if (deduplicated.has(id)) stats.duplicateTradeIds++;
    deduplicated.set(id, trade);
  }

  const sampleMap = new Map<string, VirtualLearningSample>();
  for (const sample of previous.samples) {
    if (sample && typeof sample.id === 'string') sampleMap.set(sample.id, sample);
  }

  for (const trade of deduplicated.values()) {
    const sample = toSample(trade, stats);
    if (!sample) continue;
    const existing = sampleMap.get(sample.id);
    if (!existing) stats.newSamples++;
    else if (sampleFingerprint(existing) !== sampleFingerprint(sample)) stats.updatedSamples++;
    sampleMap.set(sample.id, sample);
  }

  const samples = [...sampleMap.values()].sort((a, b) => a.closeTime - b.closeTime || a.id.localeCompare(b.id));
  const candidates = previous.candidates.map(candidate => ({ ...candidate }));
  const groups = new Map<string, VirtualLearningSample[]>();
  for (const sample of samples) {
    const key = `${cohortKey(sample)}|cell:${sample.cellKey}`;
    const group = groups.get(key) || [];
    group.push(sample);
    groups.set(key, group);
  }

  const nowTs = options.nowTs ?? Date.now();
  const minTrainTrades = Math.max(2, Math.floor(options.minTrainTrades ?? 20));
  const minTestTrades = Math.max(2, Math.floor(options.minTestTrades ?? 10));
  const minOutOfSampleTrades = Math.max(2, Math.floor(options.minOutOfSampleTrades ?? 30));
  const bootstrapIterations = options.bootstrapIterations ?? 1000;
  stats.evaluatedGroups = groups.size;

  for (const [groupKey, group] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const report = buildStrategyValidationReport(group.map(sampleAsValidationTrade), {
      nowTs,
      minTrainTrades,
      minTestTrades,
      bootstrapIterations
    });
    const cohort = report.cohorts[0];
    if (!cohort) continue;
    const resolved = resolveCandidateDirection(cohort, minOutOfSampleTrades);
    if (!resolved) continue;
    const built = buildCandidate(groupKey, group, cohort, resolved.direction, resolved.metrics, candidates, nowTs);
    if (!built) continue;
    for (const id of built.supersededIds) {
      const old = candidates.find(rule => rule.id === id);
      if (old && old.lifecycleStatus === 'CANDIDATE') {
        old.lifecycleStatus = 'SUPERSEDED';
        old.status = 'SUPERSEDED';
        old.updatedAt = nowTs;
      }
    }
    candidates.push(built.candidate);
    stats.createdCandidates++;
  }

  stats.journalSamples = samples.length;
  const state: VirtualRuleLearningState = {
    schemaVersion: VIRTUAL_RULE_LEARNING_SCHEMA_VERSION,
    updatedAt: nowTs,
    lastRunAt: nowTs,
    samples,
    candidates,
    lastRun: stats
  };
  return { state, result: stats };
}

function getStateFilePath(): string {
  if (process.env.VIRTUAL_RULE_LEARNING_PATH) {
    return path.resolve(process.env.VIRTUAL_RULE_LEARNING_PATH);
  }
  if (process.env.VITEST !== undefined || process.env.NODE_ENV === 'test') {
    return path.join(os.tmpdir(), 'ai-trading-test', 'virtual-rule-learning.json');
  }
  return path.resolve(process.cwd(), 'data/virtual-rule-learning.json');
}

function writeAtomicJson(filePath: string, value: VirtualRuleLearningState): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.tmp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2), 'utf8');
    fs.renameSync(temporary, filePath);
  } catch (error) {
    try { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); } catch {}
    throw error;
  }
}

let cachedState: VirtualRuleLearningState | null = null;
let debounceTimer: NodeJS.Timeout | null = null;

function readStateFromDisk(): VirtualRuleLearningState {
  try {
    const raw = fs.readFileSync(getStateFilePath(), 'utf8');
    return normalizeState(JSON.parse(raw));
  } catch {
    return createEmptyVirtualRuleLearningState();
  }
}

function loadState(forceRefresh = false): VirtualRuleLearningState {
  if (cachedState && !forceRefresh) return cachedState;
  cachedState = readStateFromDisk();
  return cachedState;
}

/**
 * Atomic lock shared by the main thread, scanner workers and separate processes.
 * A cycle always reloads the latest journal while holding this lock, preventing
 * an older in-memory copy from overwriting samples written by another thread.
 */
function acquireStateLock(filePath: string): (() => void) | null {
  const lockPath = `${filePath}.lock`;
  const token = `${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const descriptor = fs.openSync(lockPath, 'wx');
      fs.writeFileSync(descriptor, token, 'utf8');
      return () => {
        try { fs.closeSync(descriptor); } catch {}
        try {
          if (fs.readFileSync(lockPath, 'utf8') === token) fs.unlinkSync(lockPath);
        } catch {}
      };
    } catch (error: any) {
      if (error?.code !== 'EEXIST') throw error;
      try {
        const ageMs = Date.now() - fs.statSync(lockPath).mtimeMs;
        if (ageMs > 10 * 60_000) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {}
      return null;
    }
  }
  return null;
}

export function getVirtualRuleLearningStatus(): any {
  const state = loadState(true);
  const versions = [...state.candidates].sort((a, b) =>
    b.updatedAt - a.updatedAt || a.ruleFamilyId.localeCompare(b.ruleFamilyId) || b.ruleVersion - a.ruleVersion
  );
  return {
    schemaVersion: state.schemaVersion,
    updatedAt: state.updatedAt,
    lastRunAt: state.lastRunAt,
    lastRun: state.lastRun,
    journalSamples: state.samples.length,
    recentSamples: state.samples.slice(-100).reverse(),
    currentCandidates: versions.filter(rule => rule.lifecycleStatus === 'CANDIDATE').length,
    versions,
    methodology: {
      market: 'PAPER_ONLY',
      net: 'RECORDED_FINITE_NET_ONLY',
      cohortIsolation: 'CONFIG_COST_EXIT_AND_PATTERN_SIDE_REGIME',
      validation: 'CHRONOLOGICAL_WALK_FORWARD_WITH_CI95',
      minimumOutOfSampleTrades: 30,
      strictIndependentOos: false,
      automaticActivation: false,
      affectsTradingDecisions: false
    }
  };
}

export function runVirtualRuleLearningCycle(
  getTrades: () => any[],
  options: VirtualRuleLearningOptions = {}
): VirtualRuleLearningRunStats {
  const filePath = getStateFilePath();
  const releaseLock = acquireStateLock(filePath);
  if (!releaseLock) {
    const skipped = emptyRunStats();
    skipped.skippedDueToLock = true;
    return skipped;
  }
  try {
    const { state, result } = runVirtualRuleLearning(getTrades(), loadState(true), options);
    writeAtomicJson(filePath, state);
    cachedState = state;
    return result;
  } finally {
    releaseLock();
  }
}

export function scheduleVirtualRuleLearning(getTrades: () => any[]): void {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    try {
      runVirtualRuleLearningCycle(getTrades);
    } catch (error: any) {
      console.warn('[VIRTUAL RULE LEARNING] Cycle failed safely:', error?.message || error);
    }
  }, 30_000);
  debounceTimer.unref?.();
}

export function resetVirtualRuleLearningServiceForTest(): void {
  cachedState = null;
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = null;
}
