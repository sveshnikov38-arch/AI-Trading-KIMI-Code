import { describe, expect, it } from 'vitest';
import {
  CANONICAL_AGENT_IDS,
  getCanonicalAgent,
  knowledgeRuleBelongsToAgent,
  listCanonicalAgents,
  resolveCanonicalAgentId,
  TECHNICAL_RUNTIME_ROLES
} from './agentRegistry.ts';

 describe('canonical agent registry', () => {
  it('contains each functional role once and keeps technical fallback separate', () => {
    expect(CANONICAL_AGENT_IDS).toHaveLength(9);
    expect(new Set(CANONICAL_AGENT_IDS).size).toBe(9);
    expect(TECHNICAL_RUNTIME_ROLES[0].trainable).toBe(false);
    expect(getCanonicalAgent('COMMITTEE').executionAuthority).toBe('SOLE_FINAL_ENTRY_ARBITER');
    expect(getCanonicalAgent('ARCHIVIST').executionAuthority).toBe('KNOWLEDGE_LIFECYCLE_COORDINATOR');
  });

  it('maps legacy labels without creating duplicate agents', () => {
    expect(resolveCanonicalAgentId('scout_agent')).toBe('SCOUT');
    expect(resolveCanonicalAgentId('liquidity_hunter')).toBe('HUNTER');
    expect(resolveCanonicalAgentId('LONG_MANAGER')).toBe('BULL_ANALYST');
    expect(resolveCanonicalAgentId('risk_sentinel')).toBe('RISK_MANAGER');
    expect(resolveCanonicalAgentId('CHIEF_JUDGE')).toBe('COMMITTEE');
    expect(resolveCanonicalAgentId('unknown')).toBeNull();
  });

  it('keeps GENERAL rules shared and role rules scoped', () => {
    expect(knowledgeRuleBelongsToAgent('GENERAL', 'HUNTER')).toBe(true);
    expect(knowledgeRuleBelongsToAgent('SCANNER', 'SCOUT')).toBe(true);
    expect(knowledgeRuleBelongsToAgent('SCANNER', 'HUNTER')).toBe(false);
    expect(listCanonicalAgents().every(agent => agent.automaticActivation === false)).toBe(true);
  });
});
