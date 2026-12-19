import { describe, expect, it } from 'vitest';
import {
  getKnowledgeRuleLifecycle,
  isKnowledgeRuleActive
} from '../../src/lib/knowledgeRuleLifecycle.ts';
import { evaluateKnowledgeBaseForSignal } from './quantRiskEngine.ts';
import { formatKnowledgeBaseForPrompt, unarchiveAllRules } from './knowledgeService.ts';

describe('knowledge rule lifecycle fail-closed semantics', () => {
  it('keeps legacy and explicitly ACTIVE rules active', () => {
    expect(getKnowledgeRuleLifecycle({ id: 'legacy' })).toBe('ACTIVE');
    expect(isKnowledgeRuleActive({ id: 'legacy' })).toBe(true);
    expect(isKnowledgeRuleActive({ id: 'active', lifecycleStatus: 'ACTIVE' })).toBe(true);
  });

  it.each(['CANDIDATE', 'SHADOW', 'REJECTED', 'SUPERSEDED'])(
    'does not treat %s as active even when isArchived is false',
    lifecycleStatus => {
      const rule = { id: `rule-${lifecycleStatus}`, lifecycleStatus, isArchived: false };
      expect(isKnowledgeRuleActive(rule)).toBe(false);
    }
  );

  it('always treats isArchived=true as archived and inactive', () => {
    const rule = { id: 'archived', lifecycleStatus: 'ACTIVE', isArchived: true };
    expect(getKnowledgeRuleLifecycle(rule)).toBe('ARCHIVED');
    expect(isKnowledgeRuleActive(rule)).toBe(false);
  });

  it('cannot be bypassed by unarchive-all for candidate, shadow, rejected or superseded rules', () => {
    const rules = ['CANDIDATE', 'SHADOW', 'REJECTED', 'SUPERSEDED'].map((lifecycleStatus, index) => ({
      id: `version-${index}`,
      lifecycleStatus,
      isArchived: true
    }));
    const restored = unarchiveAllRules(rules);
    expect(restored.every(rule => rule.isArchived === false)).toBe(true);
    expect(restored.every(rule => !isKnowledgeRuleActive(rule))).toBe(true);
  });

  it('excludes every non-active lifecycle from executable signal scoring', () => {
    const rules = ['CANDIDATE', 'SHADOW', 'REJECTED', 'SUPERSEDED', 'ARCHIVED'].map((lifecycleStatus, index) => ({
      id: `inactive-${index}`,
      lifecycleStatus,
      isArchived: lifecycleStatus === 'ARCHIVED',
      text: 'Candidate hard block',
      filterIndicator: 'rsi',
      filterCondition: 'gt',
      filterValue: 70,
      filterAction: 'block',
      impact: -100,
      successRate: 1
    }));

    const result = evaluateKnowledgeBaseForSignal('BTCUSDT', { rsi: 90 }, rules);
    expect(result.isBlocked).toBe(false);
    expect(result.penaltyScore).toBe(0);
    expect(result.matchedRuleIds).toEqual([]);
  });

  it('preserves executable behavior for a legacy active blocking rule', () => {
    const result = evaluateKnowledgeBaseForSignal('BTCUSDT', { rsi: 90 }, [{
      id: 'legacy-block',
      text: 'Legacy hard block',
      filterIndicator: 'rsi',
      filterCondition: 'gt',
      filterValue: 70,
      filterAction: 'block',
      impact: -100,
      successRate: 1
    }]);
    expect(result.isBlocked).toBe(true);
    expect(result.matchedRuleIds).toEqual(['legacy-block']);
  });

  it('excludes candidates and superseded versions from AI prompts', () => {
    const prompt = formatKnowledgeBaseForPrompt([
      { id: 'active', title: 'Active rule', description: 'Use this', category: 'risk', weight: 1 },
      { id: 'candidate', title: 'Candidate secret', description: 'Do not use', category: 'risk', weight: 1, lifecycleStatus: 'CANDIDATE' },
      { id: 'old', title: 'Old version', description: 'Do not use either', category: 'risk', weight: 1, lifecycleStatus: 'SUPERSEDED' }
    ]);
    expect(prompt).toContain('Active rule');
    expect(prompt).not.toContain('Candidate secret');
    expect(prompt).not.toContain('Old version');
  });
});
