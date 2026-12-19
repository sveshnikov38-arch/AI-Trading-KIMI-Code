import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Bot, Database, GitCompareArrows, Info, RefreshCw } from 'lucide-react';
import { cn } from '../lib/utils';
import type {
  AgentAblationMetrics,
  AgentAblationPolicy,
  AgentAblationWindow,
  AgentContributionCohort,
  AgentContributionReport,
  AgentContributionVerdict
} from '../../server/services/agentContributionAnalytics.ts';
import type { MeanConfidenceInterval } from '../../server/services/strategyValidationAnalytics.ts';

const POLICIES: AgentAblationPolicy[] = [
  'FULL_COMMITTEE',
  'WITHOUT_HUNTER',
  'WITHOUT_BEAR',
  'WITHOUT_AGENTS'
];

const POLICY_META: Record<AgentAblationPolicy, { label: string; detail: string }> = {
  FULL_COMMITTEE: {
    label: 'FULL · Hunter + Bear',
    detail: 'Наблюдаемый NET сделки или 0 при подтверждённом отсутствии позиции'
  },
  WITHOUT_HUNTER: {
    label: 'Без Hunter',
    detail: 'Модельный forward NET по frozen seed и закрытым WEEX OHLCV'
  },
  WITHOUT_BEAR: {
    label: 'Без Bear',
    detail: 'Модельный forward NET по frozen seed и закрытым WEEX OHLCV'
  },
  WITHOUT_AGENTS: {
    label: 'Без Hunter и Bear',
    detail: 'Модельный forward NET по frozen seed и закрытым WEEX OHLCV'
  }
};

const VERDICT_META: Record<AgentContributionVerdict, { label: string; className: string }> = {
  BASELINE: {
    label: 'База сравнения',
    className: 'text-zinc-300'
  },
  INSUFFICIENT_DATA: {
    label: 'N < 30: недостаточно данных',
    className: 'text-amber-300'
  },
  NOT_IDENTIFIABLE: {
    label: 'Вклад не идентифицируем',
    className: 'text-zinc-400'
  },
  POSITIVE_CONTRIBUTION_SUPPORTED: {
    label: 'Положительный вклад поддержан',
    className: 'text-emerald-300'
  },
  NEGATIVE_CONTRIBUTION_SUPPORTED: {
    label: 'Отрицательный вклад поддержан',
    className: 'text-rose-300'
  },
  CONTRIBUTION_NOT_CONFIRMED: {
    label: 'Вклад статистически не подтверждён',
    className: 'text-indigo-300'
  }
};

const STATUS_LABELS: Record<AgentAblationMetrics['status'], string> = {
  COMPUTED: 'Рассчитано',
  INSUFFICIENT_DATA: 'Нет кандидатов',
  NOT_IDENTIFIABLE: 'Нет counterfactual',
  PARTIAL_COVERAGE: 'Неполное покрытие'
};

function signed(value: number | null, digits = 2): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return `${value > 0 ? '+' : ''}${value.toFixed(digits)}`;
}

function fixed(value: number | null, digits = 2): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return value.toFixed(digits);
}

function intervalText(interval: MeanConfidenceInterval | null): string {
  if (!interval) return '95% CI: —';
  return `95% CI [${signed(interval.low)}; ${signed(interval.high)}]`;
}

function dateTime(timestamp: number | null): string {
  if (timestamp === null || !Number.isFinite(timestamp)) return '—';
  return new Date(timestamp).toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function CoverageSummary({ report }: { report: AgentContributionReport }) {
  const items = [
    {
      label: 'Strict forward OOS',
      value: String(report.coverage.strictForwardEligibleSamples),
      detail: `Полный frozen-seed набор; исключено legacy/неполных ${report.coverage.strictForwardExcludedSamples}`
    },
    {
      label: 'Исполнено с полным lineage',
      value: String(report.coverage.eligibleExecutedSamples),
      detail: `Из ${report.coverage.inputTrades} входных записей сделок`
    },
    {
      label: 'Полный ablation-набор',
      value: String(report.coverage.samplesWithCompleteAblation),
      detail: 'Все 3 варианта записаны независимым evaluator'
    },
    {
      label: 'Отклонения с подтверждённым no-trade',
      value: `${report.coverage.eligibleRejectedSamples} / ${report.coverage.rejectedDecisionBundles}`,
      detail: 'Observed FULL = 0 только при отсутствии позиции и execution-конфликтов'
    },
    {
      label: 'Forward evaluator: незавершённые',
      value: String(
        report.coverage.forwardPending
        + report.coverage.forwardFailed
        + report.coverage.forwardUnsupported
        + report.coverage.forwardConflict
      ),
      detail: `Ожидают ${report.coverage.forwardPending} · ошибки ${report.coverage.forwardFailed} · DCA/не поддержано ${report.coverage.forwardUnsupported} · конфликты ${report.coverage.forwardConflict}`
    }
  ];

  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-3">
      {items.map(item => (
        <div key={item.label} className="min-w-0 border border-zinc-800/60 bg-zinc-900/30 rounded-lg p-3.5">
          <div className="text-[9px] uppercase tracking-widest font-bold text-zinc-500 mb-1.5">{item.label}</div>
          <div className="text-lg font-black font-mono text-zinc-100 break-words">{item.value}</div>
          <div className="text-[10px] leading-relaxed text-zinc-500 mt-1">{item.detail}</div>
        </div>
      ))}
    </div>
  );
}

export function AgentContributionPolicyTable({ ablationWindow }: { ablationWindow: AgentAblationWindow }) {
  return (
    <div className="border border-zinc-800/60 rounded-lg overflow-hidden">
      <div className="px-4 py-3 border-b border-zinc-800/60 flex flex-col md:flex-row md:items-center justify-between gap-2">
        <div>
          <h4 className="text-xs font-bold text-zinc-300 uppercase tracking-wider">Парное сравнение на общих кандидатах</h4>
          <p className="text-[10px] text-zinc-500 mt-1">Δ = вариант − FULL_COMMITTEE. NET и просадка указаны в USDT.</p>
        </div>
        <span className="text-[10px] font-mono text-zinc-500 shrink-0">N = {ablationWindow.candidateCount}</span>
      </div>
      <div className="hidden xl:block overflow-x-auto">
        <table className="w-full min-w-[1080px] text-xs" aria-label="OOS ablation вклада агентов">
          <thead className="text-[9px] uppercase tracking-wider text-zinc-500 bg-zinc-900/30">
            <tr>
              <th className="text-left p-3">Политика</th>
              <th className="text-right p-3">Покрытие</th>
              <th className="text-right p-3">NET</th>
              <th className="text-right p-3">NET / кандидата</th>
              <th className="text-right p-3">Макс. просадка</th>
              <th className="text-right p-3">Δ vs FULL + парный CI95</th>
              <th className="text-left p-3">Вердикт</th>
            </tr>
          </thead>
          <tbody>
            {POLICIES.map(policy => {
              const metrics = ablationWindow.policies[policy];
              const verdict = VERDICT_META[metrics.verdict];
              const isComputed = metrics.status === 'COMPUTED';
              return (
                <tr key={policy} className="border-t border-zinc-800/40 text-zinc-300 align-top">
                  <td className="p-3 min-w-0">
                    <div className="font-bold text-zinc-200">{POLICY_META[policy].label}</div>
                    <div className="text-[10px] text-zinc-500 mt-1">{POLICY_META[policy].detail}</div>
                  </td>
                  <td className="p-3 text-right font-mono">
                    <div>{metrics.evaluatedCandidateCount} / {metrics.candidateCount}</div>
                    <div className={cn(
                      'text-[10px] mt-1',
                      metrics.status === 'COMPUTED' ? 'text-emerald-400' :
                        metrics.status === 'PARTIAL_COVERAGE' ? 'text-amber-400' : 'text-zinc-500'
                    )}>
                      {STATUS_LABELS[metrics.status]} · {fixed(metrics.coveragePct, 1)}%
                    </div>
                  </td>
                  <td className={cn(
                    'p-3 text-right font-mono font-bold',
                    isComputed && (metrics.netPnlUsd || 0) > 0 ? 'text-emerald-400' :
                      isComputed && (metrics.netPnlUsd || 0) < 0 ? 'text-rose-400' : 'text-zinc-300'
                  )}>
                    {signed(metrics.netPnlUsd)}
                  </td>
                  <td className="p-3 text-right font-mono">
                    <div>{signed(metrics.expectancyPerCandidateUsd)}</div>
                    <div className="text-[10px] text-zinc-500 mt-1">{intervalText(metrics.expectancyCI95)}</div>
                  </td>
                  <td className="p-3 text-right font-mono text-amber-300">
                    {metrics.maxDrawdownUsd === null ? '—' : `${metrics.maxDrawdownUsd > 0 ? '−' : ''}${fixed(metrics.maxDrawdownUsd)}`}
                  </td>
                  <td className="p-3 text-right font-mono">
                    {policy === 'FULL_COMMITTEE' ? (
                      <span className="text-zinc-500">0.00 · база</span>
                    ) : (
                      <>
                        <div>{signed(metrics.deltaExpectancyVsFullUsd)}</div>
                        <div className="text-[10px] text-zinc-500 mt-1">{intervalText(metrics.deltaExpectancyCI95)}</div>
                        <div className="text-[10px] text-zinc-600 mt-1">Δ NET: {signed(metrics.deltaNetVsFullUsd)}</div>
                      </>
                    )}
                  </td>
                  <td className={cn('p-3 text-[11px] font-bold leading-relaxed', verdict.className)}>
                    {verdict.label}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="xl:hidden divide-y divide-zinc-800/60">
        {POLICIES.map(policy => {
          const metrics = ablationWindow.policies[policy];
          const verdict = VERDICT_META[metrics.verdict];
          const isComputed = metrics.status === 'COMPUTED';
          return (
            <article key={policy} className="p-4 space-y-3" aria-label={`Политика ${POLICY_META[policy].label}`}>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <h5 className="text-xs font-bold text-zinc-200">{POLICY_META[policy].label}</h5>
                  <p className="text-[10px] text-zinc-500 mt-1">{POLICY_META[policy].detail}</p>
                </div>
                <span className={cn(
                  'shrink-0 text-[9px] font-mono px-2 py-1 rounded border',
                  metrics.status === 'COMPUTED' ? 'border-emerald-500/20 bg-emerald-500/5 text-emerald-300' :
                    metrics.status === 'PARTIAL_COVERAGE' ? 'border-amber-500/20 bg-amber-500/5 text-amber-300' :
                      'border-zinc-700 bg-zinc-900 text-zinc-400'
                )}>
                  {metrics.evaluatedCandidateCount}/{metrics.candidateCount} · {fixed(metrics.coveragePct, 0)}%
                </span>
              </div>

              <div className="grid grid-cols-2 gap-x-4 gap-y-3 text-[11px]">
                <div>
                  <div className="text-[9px] uppercase tracking-wider text-zinc-500">NET, USDT</div>
                  <div className={cn(
                    'font-mono font-bold mt-1',
                    isComputed && (metrics.netPnlUsd || 0) > 0 ? 'text-emerald-400' :
                      isComputed && (metrics.netPnlUsd || 0) < 0 ? 'text-rose-400' : 'text-zinc-300'
                  )}>{signed(metrics.netPnlUsd)}</div>
                </div>
                <div>
                  <div className="text-[9px] uppercase tracking-wider text-zinc-500">Макс. просадка</div>
                  <div className="font-mono font-bold text-amber-300 mt-1">
                    {metrics.maxDrawdownUsd === null ? '—' : `${metrics.maxDrawdownUsd > 0 ? '−' : ''}${fixed(metrics.maxDrawdownUsd)}`}
                  </div>
                </div>
                <div>
                  <div className="text-[9px] uppercase tracking-wider text-zinc-500">NET / кандидата</div>
                  <div className="font-mono text-zinc-200 mt-1">{signed(metrics.expectancyPerCandidateUsd)}</div>
                  <div className="font-mono text-[9px] text-zinc-500 mt-1">{intervalText(metrics.expectancyCI95)}</div>
                </div>
                <div>
                  <div className="text-[9px] uppercase tracking-wider text-zinc-500">Δ vs FULL</div>
                  <div className="font-mono text-zinc-200 mt-1">
                    {policy === 'FULL_COMMITTEE' ? '0.00 · база' : signed(metrics.deltaExpectancyVsFullUsd)}
                  </div>
                  {policy !== 'FULL_COMMITTEE' && (
                    <>
                      <div className="font-mono text-[9px] text-zinc-500 mt-1">{intervalText(metrics.deltaExpectancyCI95)}</div>
                      <div className="font-mono text-[9px] text-zinc-600 mt-1">Δ NET: {signed(metrics.deltaNetVsFullUsd)}</div>
                    </>
                  )}
                </div>
              </div>

              <div className="flex items-center justify-between gap-3 pt-2 border-t border-zinc-800/50">
                <span className="text-[10px] text-zinc-500">{STATUS_LABELS[metrics.status]}</span>
                <span className={cn('text-[10px] text-right font-bold leading-relaxed', verdict.className)}>{verdict.label}</span>
              </div>
            </article>
          );
        })}
      </div>
      <div className="px-4 py-3 border-t border-zinc-800/60 text-[10px] leading-relaxed text-zinc-500">
        Если верхняя граница CI95 для Δ ниже нуля, удаление агента ухудшило NET — положительный вклад поддержан.
        Если нижняя граница выше нуля, удаление улучшило NET — поддержан отрицательный вклад. При N &lt; 30 вердикт не выносится.
        Это observational ablation, не доказательство причинности. Процент просадки не вычисляется без достоверной account equity.
      </div>
    </div>
  );
}

function CohortDetails({ cohort }: { cohort: AgentContributionCohort }) {
  const primary = cohort.primaryOutOfSample;
  const totalCandidates = cohort.chronologicalHoldout.train.candidateCount + cohort.chronologicalHoldout.outOfSample.candidateCount;
  const primaryLabel = cohort.verdictBasis === 'STRICT_FORWARD_OOS'
    ? 'Strict forward OOS'
    : cohort.verdictBasis === 'WALK_FORWARD_STITCHED_OOS'
      ? 'Stitched walk-forward · proxy'
      : 'Holdout 30% · proxy';
  return (
    <>
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3">
        <div className="border border-zinc-800/60 rounded-lg p-3.5">
          <div className="text-[9px] uppercase tracking-widest font-bold text-zinc-500">Независимый forward OOS</div>
          <div className="text-sm font-mono font-bold text-zinc-200 mt-1.5">
            N {cohort.forwardOutOfSample.outOfSample.candidateCount} · исключено {cohort.forwardOutOfSample.excludedCandidateCount}
          </div>
          <div className="text-[10px] text-zinc-500 mt-1">Frozen seed + полный ablation + только последующие закрытые WEEX OHLCV</div>
        </div>
        <div className="border border-zinc-800/60 rounded-lg p-3.5">
          <div className="text-[9px] uppercase tracking-widest font-bold text-zinc-500">Chronological 70/30</div>
          <div className="text-sm font-mono font-bold text-zinc-200 mt-1.5">
            Train {cohort.chronologicalHoldout.train.candidateCount} · OOS {cohort.chronologicalHoldout.outOfSample.candidateCount}
          </div>
          <div className="text-[10px] text-zinc-500 mt-1">Всего {totalCandidates}; proxy, не строгий независимый OOS</div>
        </div>
        <div className="border border-zinc-800/60 rounded-lg p-3.5">
          <div className="text-[9px] uppercase tracking-widest font-bold text-zinc-500">Walk-forward</div>
          <div className="text-sm font-mono font-bold text-zinc-200 mt-1.5">
            Окон {cohort.walkForward.folds.length} · stitched N {cohort.walkForward.stitchedOutOfSample?.candidateCount ?? 0}
          </div>
          <div className="text-[10px] text-zinc-500 mt-1">Общие границы и кандидаты; параметры не оптимизируются</div>
        </div>
        <div className="border border-zinc-800/60 rounded-lg p-3.5">
          <div className="text-[9px] uppercase tracking-widest font-bold text-zinc-500">Основная проверочная выборка</div>
          <div className="text-sm font-mono font-bold text-zinc-200 mt-1.5">
            {primaryLabel} · N {primary.candidateCount}
          </div>
          <div className="text-[10px] text-zinc-500 mt-1">{dateTime(primary.fromDecisionTime)} — {dateTime(primary.toDecisionTime)}</div>
        </div>
      </div>
      <AgentContributionPolicyTable ablationWindow={primary} />
    </>
  );
}

export function AgentContributionPanel({ refreshSignal = 0 }: { refreshSignal?: number }) {
  const [report, setReport] = useState<AgentContributionReport | null>(null);
  const [selectedKey, setSelectedKey] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    fetch('/api/analytics/agent-contribution', {
      headers: { Accept: 'application/json' },
      signal: controller.signal
    })
      .then(async response => {
        const body = await response.json();
        if (!response.ok || !body.success || !body.report) {
          throw new Error(body.error || `HTTP ${response.status}`);
        }
        setReport(body.report as AgentContributionReport);
      })
      .catch(reason => {
        if (reason?.name !== 'AbortError') setError(String(reason?.message || reason));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [refreshSignal]);

  const cohort = useMemo(() => {
    if (!report?.cohorts.length) return null;
    return report.cohorts.find(item => item.key === selectedKey) || report.cohorts[0];
  }, [report, selectedKey]);

  return (
    <section className="bg-zinc-950 border border-zinc-800/60 rounded-xl p-4 md:p-6 space-y-5" aria-labelledby="agent-contribution-title">
      <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <GitCompareArrows className="w-5 h-5 text-indigo-400 shrink-0" />
            <h3 id="agent-contribution-title" className="text-base font-bold text-zinc-100">Вклад Hunter и Bear: OOS ablation</h3>
          </div>
          <p className="text-xs text-zinc-400 mt-1.5 leading-relaxed">
            Парные различия NET после издержек, CI95 и просадка. Полный независимый forward OOS имеет приоритет;
            хронологический holdout и walk-forward остаются вспомогательными proxy.
          </p>
        </div>
        <div className="text-[10px] text-zinc-500 font-mono shrink-0">
          {report ? `Расчёт: ${dateTime(Date.parse(report.generatedAt))}` : 'Read-only расчёт'}
        </div>
      </div>

      <div className="flex items-start gap-2.5 rounded-lg border border-indigo-500/20 bg-indigo-500/5 p-3 text-[11px] leading-relaxed text-indigo-200/80">
        <Info className="w-4 h-4 mt-0.5 shrink-0 text-indigo-400" />
        <p>
          Наблюдаемый NET и модельные counterfactual outcomes разделены. Нулевой FULL допустим только для отклонённого
          решения с подтверждённым отсутствием позиции; отсутствующий variant outcome нулём не заменяется.
          Funding и DCA не моделируются, gaps и конфликты исключаются. Strict forward OOS подтверждает независимую
          post-decision оценку, но counterfactual NET остаётся модельным, а не фактическим исполнением.
          Панель не меняет голоса, риски, ордера или автопилот.
        </p>
      </div>

      {loading && (
        <div className="py-10 text-center text-xs text-zinc-500 flex items-center justify-center gap-2">
          <RefreshCw className="w-4 h-4 animate-spin" /> Проверка lineage и ablation-покрытия…
        </div>
      )}

      {!loading && error && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-4 text-xs text-rose-300 flex items-start gap-2" role="alert">
          <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
          <span>Не удалось получить оценку вклада агентов: {error}</span>
        </div>
      )}

      {!loading && !error && report && (
        <>
          <CoverageSummary report={report} />
          <p className="text-[10px] text-zinc-500 leading-relaxed -mt-2">
            В сравнение входят исполненные решения со строгим lineage и отклонённые решения с frozen seed,
            подтверждённым отсутствием позиции. Для последних наблюдаемый FULL равен нулю, а ценность veto оценивается
            только после полного forward-набора всех трёх вариантов; неполное покрытие вердикта не даёт.
          </p>

          {report.cohorts.length === 0 ? (
            <div className="py-8 text-center space-y-2 border border-zinc-800/60 rounded-lg">
              <Database className="w-7 h-7 mx-auto text-zinc-600" />
              <p className="text-sm font-semibold text-zinc-300">Нет решений со строгим agent lineage</p>
              <p className="text-xs text-zinc-500 max-w-2xl mx-auto leading-relaxed px-4">
                Нужны закрытые сделки с сохранённым NET либо отклонённые решения с frozen seed и подтверждённым
                отсутствием позиции. В обоих случаях обязательны связанный DecisionBundle, валидные envelopes
                и непротиворечивые decision ID. Конфликтные записи исключаются, а не исправляются задним числом.
              </p>
            </div>
          ) : cohort && (
            <>
              <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_auto] gap-3 items-end">
                <label className="block min-w-0">
                  <span className="block text-[10px] uppercase tracking-widest font-bold text-zinc-500 mb-1.5">Однородная когорта</span>
                  <select
                    aria-label="Когорта вклада агентов"
                    value={cohort.key}
                    onChange={event => setSelectedKey(event.target.value)}
                    className="w-full bg-zinc-900 border border-zinc-700 rounded-lg px-3 py-2.5 text-xs text-zinc-200 outline-none focus:border-indigo-500 focus-visible:ring-2 focus-visible:ring-indigo-500/40"
                  >
                    {report.cohorts.map(item => (
                      <option key={item.key} value={item.key}>
                        {item.market} · {item.configVersion} · издержки v{item.costModelVersion ?? '—'} · выход v{item.exitLogicVersion ?? '—'} · N={item.chronologicalHoldout.train.candidateCount + item.chronologicalHoldout.outOfSample.candidateCount}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="text-[10px] text-zinc-500 xl:text-right leading-relaxed">
                  {dateTime(cohort.firstDecisionTime)} — {dateTime(cohort.lastDecisionTime)}<br />
                  PAPER и REAL, версии конфигурации, издержек и выходов не смешиваются.
                </div>
              </div>

              {report.status === 'OBSERVED_ONLY_COUNTERFACTUALS_MISSING' && (
                <div className="rounded-lg border border-amber-500/25 bg-amber-500/5 p-3.5 text-[11px] leading-relaxed text-amber-200/90 flex items-start gap-2.5">
                  <Bot className="w-4 h-4 mt-0.5 shrink-0" />
                  <span>
                    Пока доступен наблюдаемый NET базового комитета, но полного OOS counterfactual-покрытия нет.
                    Отсутствие вердикта не означает нулевой, положительный или отрицательный вклад агента.
                  </span>
                </div>
              )}

              <CohortDetails cohort={cohort} />
            </>
          )}
        </>
      )}
    </section>
  );
}

export default AgentContributionPanel;
