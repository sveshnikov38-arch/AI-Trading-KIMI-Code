import { describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  createEmptyVirtualRuleLearningState,
  getVirtualRuleLearningStatus,
  resetVirtualRuleLearningServiceForTest,
  runVirtualRuleLearning,
  runVirtualRuleLearningCycle,
  type VirtualLearningSample
} from './virtualRuleLearningService.ts';
import { isKnowledgeRuleActive } from '../../src/lib/knowledgeRuleLifecycle.ts';
import { createKnowledgeRouter } from '../routes/knowledgeRoutes.ts';

const NOW = 1_800_000_000_000;

function makeTrade(index: number, overrides: Record<string, any> = {}): any {
  const pnl = overrides.pnl ?? 1;
  const closeTime = NOW - (100 - index) * 60_000;
  return {
    id: `paper-${index}`,
    symbol: 'BTC/USDT:USDT',
    side: 'LONG',
    status: 'CLOSED',
    isReal: false,
    dataOrigin: 'PAPER',
    openTime: closeTime - 30_000,
    closeTime,
    entryPrice: 100,
    closePrice: 100 + pnl,
    amount: 10,
    initialAmount: 10,
    leverage: 1,
    pnl,
    pnlPercent: pnl * 10,
    configVersion: 'config-a',
    costModelVersion: 2,
    exitLogicVersion: 1,
    matchedPattern: 'VWAP_REVERSAL',
    marketRegime: 'RANGING',
    closeReasonCode: pnl >= 0 ? 'TAKE_PROFIT' : 'STOP_LOSS',
    ...overrides
  };
}

function makePositiveTrades(count = 60): any[] {
  return Array.from({ length: count }, (_, index) => makeTrade(index));
}

const OPTIONS = { nowTs: NOW, bootstrapIterations: 200 };

describe('deterministic continuous PAPER rule learning', () => {
  it('creates an inactive evidence-based candidate only after OOS, CI and walk-forward gates', () => {
    const { state, result } = runVirtualRuleLearning(makePositiveTrades(), undefined, OPTIONS);

    expect(result.eligiblePaperTrades).toBe(60);
    expect(result.newSamples).toBe(60);
    expect(result.createdCandidates).toBe(1);
    expect(state.candidates).toHaveLength(1);

    const candidate = state.candidates[0];
    expect(candidate.lifecycleStatus).toBe('CANDIDATE');
    expect(candidate.validationStatus).toBe('PASSED_CANDIDATE_GATES');
    expect(candidate.source).toBe('DETERMINISTIC_PAPER_WALK_FORWARD');
    expect(candidate.ruleVersion).toBe(1);
    expect(candidate.ruleFamilyId).toBeTruthy();
    expect(candidate.parentRuleId).toBeUndefined();
    expect(candidate.successRate).toBe(1);
    expect(candidate.usageCount).toBe(0);
    expect(candidate).not.toHaveProperty('filterIndicator');
    expect(candidate).not.toHaveProperty('impact');
    expect(candidate.evidence.market).toBe('PAPER');
    expect(candidate.evidence.configVersion).toBe('config-a');
    expect(candidate.evidence.costModelVersion).toBe(2);
    expect(candidate.evidence.exitLogicVersion).toBe(1);
    expect(candidate.evidence.outOfSample.sampleSize).toBeGreaterThanOrEqual(30);
    expect(candidate.evidence.outOfSample.expectancyCI95?.low).toBeGreaterThan(0);
    expect(candidate.evidence.walkForward.folds.length).toBeGreaterThanOrEqual(2);
    expect(candidate.evidence.isStrictIndependentOos).toBe(false);
    expect(isKnowledgeRuleActive(candidate)).toBe(false);
  });

  it('is idempotent across repeated cycles and duplicate trade ids', () => {
    const duplicateInput = [...makePositiveTrades(), makeTrade(59, { pnl: 1.2 })];
    const first = runVirtualRuleLearning(duplicateInput, undefined, OPTIONS);
    const second = runVirtualRuleLearning(duplicateInput, first.state, { ...OPTIONS, nowTs: NOW + 1000 });

    expect(first.state.samples).toHaveLength(60);
    expect(first.state.samples.find(sample => sample.id === 'paper-59')?.pnl).toBe(1.2);
    expect(second.result.newSamples).toBe(0);
    expect(second.result.updatedSamples).toBe(0);
    expect(second.result.createdCandidates).toBe(0);
    expect(second.state.candidates).toEqual(first.state.candidates);
  });

  it('creates a linked superseding version for new evidence without activating either version', () => {
    const first = runVirtualRuleLearning(makePositiveTrades(), undefined, OPTIONS);
    const original = first.state.candidates[0];
    const extended = [...makePositiveTrades(), makeTrade(60, { pnl: 1.2 })];
    const second = runVirtualRuleLearning(extended, first.state, { ...OPTIONS, nowTs: NOW + 60_000 });

    expect(second.result.createdCandidates).toBe(1);
    expect(second.state.candidates).toHaveLength(2);
    const superseded = second.state.candidates.find(rule => rule.id === original.id)!;
    const latest = second.state.candidates.find(rule => rule.id !== original.id)!;
    expect(superseded.lifecycleStatus).toBe('SUPERSEDED');
    expect(latest.lifecycleStatus).toBe('CANDIDATE');
    expect(latest.ruleFamilyId).toBe(original.ruleFamilyId);
    expect(latest.ruleVersion).toBe(2);
    expect(latest.parentRuleId).toBe(original.id);
    expect(latest.supersedesRuleId).toBe(original.id);
    expect(second.state.candidates.every(rule => !isKnowledgeRuleActive(rule))).toBe(true);
  });

  it('never mixes REAL trades, missing NET or another configuration into a PAPER cohort', () => {
    const paper = makePositiveTrades();
    const contaminants = [
      ...Array.from({ length: 100 }, (_, index) => makeTrade(1000 + index, {
        id: `real-${index}`,
        isReal: true,
        dataOrigin: 'LIVE',
        pnl: -100
      })),
      ...Array.from({ length: 60 }, (_, index) => makeTrade(2000 + index, {
        id: `other-config-${index}`,
        configVersion: 'config-b',
        pnl: -1
      })),
      makeTrade(3000, { id: 'missing-net', pnl: undefined }),
      makeTrade(3001, { id: 'nan-net', pnl: Number.NaN })
    ];

    const { state, result } = runVirtualRuleLearning([...paper, ...contaminants], undefined, OPTIONS);
    const candidate = state.candidates.find(rule => rule.evidence.configVersion === 'config-a')!;
    const otherConfigCandidate = state.candidates.find(rule => rule.evidence.configVersion === 'config-b')!;
    expect(result.excludedRealTrades).toBe(100);
    expect(result.excludedMissingNet).toBe(2);
    expect(state.samples).toHaveLength(120);
    expect(state.candidates).toHaveLength(2);
    expect(candidate.evidence.configVersion).toBe('config-a');
    expect(candidate.evidence.sampleSize).toBe(60);
    expect(candidate.evidence.outOfSample.expectancyUsd).toBeGreaterThan(0);
    expect(otherConfigCandidate.evidence.sampleSize).toBe(60);
    expect(otherConfigCandidate.evidence.outOfSample.expectancyUsd).toBeLessThan(0);
    expect(state.samples.filter(sample => sample.configVersion === 'config-a')).toHaveLength(60);
    expect(state.samples.filter(sample => sample.configVersion === 'config-b')).toHaveLength(60);
  });

  it('does not create a candidate from an insufficient sample or one trade', () => {
    const insufficient = runVirtualRuleLearning(makePositiveTrades(40), undefined, OPTIONS);
    const single = runVirtualRuleLearning([makeTrade(0)], undefined, OPTIONS);
    expect(insufficient.result.createdCandidates).toBe(0);
    expect(insufficient.state.candidates).toEqual([]);
    expect(single.result.createdCandidates).toBe(0);
    expect(single.state.candidates).toEqual([]);
  });

  it('supports a negative-expectancy candidate only with negative OOS CI and fold consistency', () => {
    const losses = Array.from({ length: 60 }, (_, index) => makeTrade(index, { pnl: -1 }));
    const { state } = runVirtualRuleLearning(losses, undefined, OPTIONS);
    expect(state.candidates).toHaveLength(1);
    expect(state.candidates[0].evidence.direction).toBe('NEGATIVE');
    expect(state.candidates[0].evidence.outOfSample.expectancyCI95?.high).toBeLessThan(0);
    expect(state.candidates[0].successRate).toBe(0);
    expect(isKnowledgeRuleActive(state.candidates[0])).toBe(false);
  });

  it('keeps the durable journal as compact samples rather than live trade objects or credentials', () => {
    const trade = makeTrade(0, { apiKey: 'must-not-be-stored', secret: 'must-not-be-stored' });
    const { state } = runVirtualRuleLearning([trade], undefined, OPTIONS);
    const serialized = JSON.stringify(state);
    expect(serialized).not.toContain('must-not-be-stored');
    expect(serialized).not.toContain('apiKey');
    expect(serialized).not.toContain('secret');
    expect(state.samples[0]).toMatchObject({
      id: 'paper-0',
      pnl: 1,
      configVersion: 'config-a',
      dataOrigin: 'PAPER'
    } satisfies Partial<VirtualLearningSample>);
  });

  it('returns a structurally empty state for invalid persisted input', () => {
    expect(createEmptyVirtualRuleLearningState().candidates).toEqual([]);
    const { state } = runVirtualRuleLearning([], { nope: true } as any, OPTIONS);
    expect(state.schemaVersion).toBe(1);
    expect(state.samples).toEqual([]);
    expect(state.candidates).toEqual([]);
  });

  it('persists idempotent catch-up and linked versions in an isolated durable journal', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'virtual-rule-learning-test-'));
    const filePath = path.join(directory, 'journal.json');
    const previousPath = process.env.VIRTUAL_RULE_LEARNING_PATH;
    process.env.VIRTUAL_RULE_LEARNING_PATH = filePath;
    resetVirtualRuleLearningServiceForTest();
    try {
      const trades = makePositiveTrades();
      const first = runVirtualRuleLearningCycle(() => trades, OPTIONS);
      const repeated = runVirtualRuleLearningCycle(() => trades, { ...OPTIONS, nowTs: NOW + 1000 });
      const extended = runVirtualRuleLearningCycle(
        () => [...trades, makeTrade(60, { pnl: 1.2 })],
        { ...OPTIONS, nowTs: NOW + 2000 }
      );

      expect(first.createdCandidates).toBe(1);
      expect(repeated.createdCandidates).toBe(0);
      expect(repeated.newSamples).toBe(0);
      expect(extended.createdCandidates).toBe(1);
      const status = getVirtualRuleLearningStatus();
      expect(status.journalSamples).toBe(61);
      expect(status.recentSamples).toHaveLength(61);
      expect(status.currentCandidates).toBe(1);
      expect(status.versions).toHaveLength(2);
      expect(status.versions.map((rule: any) => rule.lifecycleStatus).sort()).toEqual(['CANDIDATE', 'SUPERSEDED']);
      expect(fs.existsSync(filePath)).toBe(true);
      expect(fs.existsSync(`${filePath}.lock`)).toBe(false);
      expect(JSON.stringify(status)).not.toContain('apiKey');
    } finally {
      if (previousPath === undefined) delete process.env.VIRTUAL_RULE_LEARNING_PATH;
      else process.env.VIRTUAL_RULE_LEARNING_PATH = previousPath;
      resetVirtualRuleLearningServiceForTest();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('reloads another writer\'s durable state and skips safely while the journal is locked', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'virtual-rule-learning-lock-test-'));
    const filePath = path.join(directory, 'journal.json');
    const previousPath = process.env.VIRTUAL_RULE_LEARNING_PATH;
    process.env.VIRTUAL_RULE_LEARNING_PATH = filePath;
    resetVirtualRuleLearningServiceForTest();
    try {
      runVirtualRuleLearningCycle(() => makePositiveTrades(), OPTIONS);
      const externallyWritten = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      externallyWritten.samples.push({
        ...externallyWritten.samples[0],
        id: 'external-writer-sample',
        closeTime: externallyWritten.samples[0].closeTime + 1
      });
      fs.writeFileSync(filePath, JSON.stringify(externallyWritten), 'utf8');
      runVirtualRuleLearningCycle(() => makePositiveTrades(), { ...OPTIONS, nowTs: NOW + 1000 });
      expect(getVirtualRuleLearningStatus().journalSamples).toBe(61);

      fs.writeFileSync(`${filePath}.lock`, 'another-writer', 'utf8');
      const skipped = runVirtualRuleLearningCycle(() => [], { ...OPTIONS, nowTs: NOW + 2000 });
      expect(skipped.skippedDueToLock).toBe(true);
      expect(getVirtualRuleLearningStatus().journalSamples).toBe(61);
    } finally {
      if (previousPath === undefined) delete process.env.VIRTUAL_RULE_LEARNING_PATH;
      else process.env.VIRTUAL_RULE_LEARNING_PATH = previousPath;
      resetVirtualRuleLearningServiceForTest();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('exposes the journal through a read-only status route without an activation or run mutation', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'virtual-rule-learning-route-test-'));
    const filePath = path.join(directory, 'journal.json');
    const previousPath = process.env.VIRTUAL_RULE_LEARNING_PATH;
    process.env.VIRTUAL_RULE_LEARNING_PATH = filePath;
    resetVirtualRuleLearningServiceForTest();
    try {
      runVirtualRuleLearningCycle(() => makePositiveTrades(), OPTIONS);
      const router = createKnowledgeRouter({} as any);
      const layer = router.stack.find((item: any) => item.route?.path === '/virtual-rule-learning/status');
      const route = layer.route as any;
      expect(route.methods.get).toBe(true);
      expect(router.stack.some((item: any) => item.route?.path === '/virtual-rule-learning/status' && item.route?.methods?.post)).toBe(false);
      const res: any = {
        statusCode: 200,
        body: null,
        status(code: number) { this.statusCode = code; return this; },
        json(body: any) { this.body = body; return this; }
      };
      await route.stack[0].handle({} as any, res, () => {});
      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.journalSamples).toBe(60);
      expect(res.body.data.methodology.affectsTradingDecisions).toBe(false);
      expect(res.body.data.versions[0].evidence.activation).toBe('MANUAL_ONLY');
    } finally {
      if (previousPath === undefined) delete process.env.VIRTUAL_RULE_LEARNING_PATH;
      else process.env.VIRTUAL_RULE_LEARNING_PATH = previousPath;
      resetVirtualRuleLearningServiceForTest();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
