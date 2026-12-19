import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AgentContributionPolicyTable } from './AgentContributionPanel.tsx';
import { AppErrorBoundary } from './LoginGate.tsx';
import type {
  AgentAblationMetrics,
  AgentAblationPolicy,
  AgentAblationWindow
} from '../../server/services/agentContributionAnalytics.ts';

const POLICIES: AgentAblationPolicy[] = [
  'FULL_COMMITTEE',
  'WITHOUT_HUNTER',
  'WITHOUT_BEAR',
  'WITHOUT_AGENTS'
];

function metrics(policy: AgentAblationPolicy, overrides: Partial<AgentAblationMetrics> = {}): AgentAblationMetrics {
  return {
    policy,
    status: 'NOT_IDENTIFIABLE',
    candidateCount: 30,
    evaluatedCandidateCount: 0,
    coveragePct: 0,
    netPnlUsd: null,
    expectancyPerCandidateUsd: null,
    expectancyCI95: null,
    maxDrawdownUsd: null,
    maxDrawdownPct: null,
    deltaNetVsFullUsd: null,
    deltaExpectancyVsFullUsd: null,
    deltaExpectancyCI95: null,
    verdict: policy === 'FULL_COMMITTEE' ? 'BASELINE' : 'NOT_IDENTIFIABLE',
    ...overrides
  };
}

function windowWith(policies: Partial<Record<AgentAblationPolicy, AgentAblationMetrics>>): AgentAblationWindow {
  return {
    candidateCount: 30,
    fromDecisionTime: Date.UTC(2026, 0, 1),
    toDecisionTime: Date.UTC(2026, 1, 1),
    policies: Object.fromEntries(POLICIES.map(policy => [
      policy,
      policies[policy] || metrics(policy)
    ])) as AgentAblationWindow['policies']
  };
}

describe('AgentContributionPolicyTable', () => {
  it('renders missing counterfactuals as unidentifiable rather than zero or positive contribution', () => {
    const markup = renderToStaticMarkup(
      <AgentContributionPolicyTable ablationWindow={windowWith({
        FULL_COMMITTEE: metrics('FULL_COMMITTEE', {
          status: 'COMPUTED',
          evaluatedCandidateCount: 30,
          coveragePct: 100,
          netPnlUsd: 60,
          expectancyPerCandidateUsd: 2,
          maxDrawdownUsd: 4,
          deltaNetVsFullUsd: 0,
          deltaExpectancyVsFullUsd: 0
        })
      })} />
    );

    expect(markup).toContain('Наблюдаемый NET сделки или 0 при подтверждённом отсутствии позиции');
    expect(markup).toContain('Вклад не идентифицируем');
    expect(markup).toContain('0 / 30');
    expect(markup).not.toContain('Положительный вклад поддержан');
  });

  it('renders paired CI95 and a positive verdict only for a computed ablation variant', () => {
    const pairedCi = {
      low: -1,
      high: -1,
      method: 'DETERMINISTIC_BOOTSTRAP_PERCENTILE' as const,
      iterations: 300
    };
    const markup = renderToStaticMarkup(
      <AgentContributionPolicyTable ablationWindow={windowWith({
        FULL_COMMITTEE: metrics('FULL_COMMITTEE', {
          status: 'COMPUTED',
          evaluatedCandidateCount: 30,
          coveragePct: 100,
          netPnlUsd: 60,
          expectancyPerCandidateUsd: 2,
          maxDrawdownUsd: 4,
          deltaNetVsFullUsd: 0,
          deltaExpectancyVsFullUsd: 0
        }),
        WITHOUT_HUNTER: metrics('WITHOUT_HUNTER', {
          status: 'COMPUTED',
          evaluatedCandidateCount: 30,
          coveragePct: 100,
          netPnlUsd: 30,
          expectancyPerCandidateUsd: 1,
          maxDrawdownUsd: 6,
          deltaNetVsFullUsd: -30,
          deltaExpectancyVsFullUsd: -1,
          deltaExpectancyCI95: pairedCi,
          verdict: 'POSITIVE_CONTRIBUTION_SUPPORTED'
        })
      })} />
    );

    expect(markup).toContain('Положительный вклад поддержан');
    expect(markup).toContain('95% CI [-1.00; -1.00]');
    expect(markup).toContain('Δ NET: -30.00');
    expect(markup).toContain('observational');
  });
});


describe('AppErrorBoundary', () => {
  it('renders children while healthy and a safe recovery view after an error', () => {
    const boundary = new AppErrorBoundary({ children: 'Рабочий раздел', title: 'Тестовый раздел' });
    expect(renderToStaticMarkup(boundary.render() as any)).toContain('Рабочий раздел');

    boundary.state = AppErrorBoundary.getDerivedStateFromError();
    const fallback = renderToStaticMarkup(boundary.render() as any);
    expect(fallback).toContain('role="alert"');
    expect(fallback).toContain('Тестовый раздел');
    expect(fallback).toContain('Повторить');
    expect(fallback).toContain('Обновить страницу');
  });

  it('resets the error when navigation changes resetKey', () => {
    const boundary = new AppErrorBoundary({ children: 'Раздел', resetKey: 'history' });
    boundary.state = { hasError: true };
    boundary.setState = vi.fn();

    boundary.componentDidUpdate({ children: 'Раздел', resetKey: 'history' });
    expect(boundary.setState).not.toHaveBeenCalled();

    boundary.componentDidUpdate({ children: 'Раздел', resetKey: 'analytics' });
    expect(boundary.setState).toHaveBeenCalledWith({ hasError: false });
  });
});
