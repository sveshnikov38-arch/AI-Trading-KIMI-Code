import { describe, expect, it } from 'vitest';
import {
  buildAgentRuleSet,
  buildAgentRuleSetBindings,
  isValidAgentRuleSet
} from './agentRuleSetService.ts';

const cohort = { configVersion: 'cfg-test', costModelVersion: 1, exitLogicVersion: 2 };
const rules: any[] = [
  { id: 'shared', agent: 'GENERAL', text: 'shared', impact: 1 },
  { id: 'scanner-active', agent: 'SCANNER', text: 'active', filterAction: 'block' },
  { id: 'scanner-shadow', agent: 'SCANNER', text: 'shadow', lifecycleStatus: 'SHADOW' },
  { id: 'manager', agent: 'MANAGER', text: 'risk' }
];

 describe('agent RuleSet versioning', () => {
  it('builds deterministic role-scoped hashes and excludes non-active rules', () => {
    const first = buildAgentRuleSet({ agentId: 'SCOUT', knowledgeBase: rules, boundAt: 1000, cohort, matchedRuleIds: ['scanner-active', 'scanner-shadow'] });
    const reordered = buildAgentRuleSet({ agentId: 'SCOUT', knowledgeBase: [...rules].reverse(), boundAt: 2000, cohort, matchedRuleIds: ['scanner-active'] });
    expect(first.ruleSetHash).toBe(reordered.ruleSetHash);
    expect(first.version).toBe(reordered.version);
    expect(first.activeRuleIds).toEqual(['scanner-active', 'shared']);
    expect(first.matchedRuleIds).toEqual(['scanner-active']);
    expect(first.boundAt).toBe(1000);
    expect(isValidAgentRuleSet(first)).toBe(true);
  });

  it('changes the version when executable content or cohort changes', () => {
    const base = buildAgentRuleSet({ agentId: 'SCOUT', knowledgeBase: rules, boundAt: 1000, cohort });
    const changedText = buildAgentRuleSet({ agentId: 'SCOUT', knowledgeBase: rules.map(rule => rule.id === 'scanner-active' ? { ...rule, text: 'changed' } : rule), boundAt: 1000, cohort });
    const changedCohort = buildAgentRuleSet({ agentId: 'SCOUT', knowledgeBase: rules, boundAt: 1000, cohort: { ...cohort, exitLogicVersion: 3 } });
    const executable = rules.map(rule => rule.id === 'scanner-active' ? {
      ...rule,
      executionContract: {
        version: 1,
        scope: { symbol: 'BTC/USDT', side: 'LONG', signalFamily: 'SAR', marketRegime: 'RANGING', market: 'PAPER', marketType: 'FUTURES', timeframe: 'UNSPECIFIED' },
        action: { type: 'SCORE_BONUS', points: 1 }
      }
    } : rule);
    const contractBase = buildAgentRuleSet({ agentId: 'SCOUT', knowledgeBase: executable, boundAt: 1000, cohort });
    const changedContract = buildAgentRuleSet({
      agentId: 'SCOUT',
      knowledgeBase: executable.map(rule => rule.id === 'scanner-active' ? {
        ...rule,
        executionContract: { ...rule.executionContract, action: { type: 'SCORE_PENALTY', points: 1 } }
      } : rule),
      boundAt: 1000,
      cohort
    });
    expect(base.ruleSetHash).not.toBe(changedText.ruleSetHash);
    expect(base.ruleSetHash).not.toBe(changedCohort.ruleSetHash);
    expect(contractBase.ruleSetHash).not.toBe(changedContract.ruleSetHash);
  });

  it('binds all canonical roles observation-only without activating candidates', () => {
    const bindings = buildAgentRuleSetBindings(rules, { boundAt: 1000, cohort });
    expect(Object.keys(bindings)).toHaveLength(9);
    expect(bindings.RISK_MANAGER.activeRuleIds).toContain('manager');
    expect(bindings.ARCHIVIST.affectsTradingDecisions).toBe(false);
    expect(bindings.HUNTER.activation).toBe('MANUAL_ONLY');
  });
});
