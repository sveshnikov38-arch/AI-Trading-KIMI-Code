import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Database, Info, RefreshCw, ShieldCheck } from 'lucide-react';
import { cn } from '../lib/utils';

interface ConfidenceInterval {
  low: number;
  high: number;
  iterations: number;
}

interface ValidationMetrics {
  sampleSize: number;
  wins: number;
  losses: number;
  breakeven: number;
  netPnlUsd: number;
  expectancyUsd: number;
  expectancyReturnOnMarginPct: number | null;
  expectancyCI95: ConfidenceInterval | null;
  returnOnMarginCI95: ConfidenceInterval | null;
  profitFactor: number | null;
  maxDrawdownUsd: number;
  maxDrawdownPct: null;
}

interface WalkForwardFold {
  fold: number;
  trainStartIndex: number;
  trainEndIndex: number;
  testStartIndex: number;
  testEndIndex: number;
  trainFromCloseTime: number;
  trainToCloseTime: number;
  testFromCloseTime: number;
  testToCloseTime: number;
  train: ValidationMetrics;
  test: ValidationMetrics;
}

type Verdict =
  | 'INSUFFICIENT_DATA'
  | 'NEGATIVE_EXPECTANCY_SUPPORTED'
  | 'NO_POSITIVE_EDGE_OBSERVED'
  | 'UNSTABLE_ACROSS_FOLDS'
  | 'POSITIVE_EXPECTANCY_NOT_CONFIRMED'
  | 'POSITIVE_EXPECTANCY_SUPPORTED';

interface ValidationCohort {
  key: string;
  market: 'PAPER' | 'REAL';
  configVersion: string;
  costModelVersion: number | null;
  exitLogicVersion: number | null;
  firstCloseTime: number;
  lastCloseTime: number;
  pnlSources: Record<string, number>;
  all: ValidationMetrics;
  chronologicalHoldout: {
    isStrictIndependentOos: false;
    train: ValidationMetrics;
    outOfSample: ValidationMetrics;
  };
  walkForward: {
    status: 'INSUFFICIENT_DATA' | 'COMPUTED';
    minTrainTrades: number;
    minTestTrades: number;
    folds: WalkForwardFold[];
    stitchedOutOfSample: ValidationMetrics | null;
    positiveTestFolds: number;
    negativeTestFolds: number;
  };
  verdict: Verdict;
  verdictBasis: 'CHRONOLOGICAL_HOLDOUT' | 'WALK_FORWARD_STITCHED_OOS';
}

interface StrategyValidationReport {
  generatedAt: string;
  exclusions: {
    inputTrades: number;
    duplicateTradeIds: number;
    missingTradeId: number;
    nonOperational: number;
    notClosed: number;
    missingCloseTime: number;
    missingNetPnl: number;
    missingMargin: number;
    eligibleTrades: number;
  };
  cohorts: ValidationCohort[];
}

const VERDICT_META: Record<Verdict, { label: string; description: string; className: string }> = {
  INSUFFICIENT_DATA: {
    label: 'Недостаточно OOS-данных',
    description: 'Для статистического вывода нужно не менее 30 наблюдений в выбранной проверочной выборке.',
    className: 'border-zinc-700 bg-zinc-900/70 text-zinc-300'
  },
  NEGATIVE_EXPECTANCY_SUPPORTED: {
    label: 'Отрицательное ожидание подтверждено выборкой',
    description: 'Верхняя граница 95% интервала ожидания ниже нуля. Это не прогноз каждой следующей сделки.',
    className: 'border-red-500/30 bg-red-500/10 text-red-300'
  },
  NO_POSITIVE_EDGE_OBSERVED: {
    label: 'Положительное ожидание не наблюдается',
    description: 'Средний проверочный NET не положителен, но отрицательный эффект статистически не доказан.',
    className: 'border-amber-500/30 bg-amber-500/10 text-amber-300'
  },
  UNSTABLE_ACROSS_FOLDS: {
    label: 'Результат неустойчив между окнами',
    description: 'Положительное среднее не воспроизводится в большинстве walk-forward тестовых окон.',
    className: 'border-amber-500/30 bg-amber-500/10 text-amber-300'
  },
  POSITIVE_EXPECTANCY_NOT_CONFIRMED: {
    label: 'Положительный NET без статистического подтверждения',
    description: 'Среднее положительно, но интервал включает ноль либо walk-forward окон недостаточно.',
    className: 'border-indigo-500/30 bg-indigo-500/10 text-indigo-300'
  },
  POSITIVE_EXPECTANCY_SUPPORTED: {
    label: 'Положительное ожидание поддержано проверкой',
    description: 'Нижняя граница интервала выше нуля и результат воспроизводится в большинстве окон. Это не гарантия будущей прибыли.',
    className: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
  }
};

const SOURCE_LABELS: Record<string, string> = {
  CONFIRMED_NET_FROM_ACTUAL_FILLS: 'Фактический NET',
  ESTIMATED_NET_FROM_ACTUAL_FILL: 'Оценочный NET',
  MIXED_ACTUAL_AND_ESTIMATED_NET: 'Смешанный NET',
  LEGACY_OR_UNSPECIFIED_NET: 'NET без указанного источника',
  RECORDED_MODELED_NET: 'Модельный paper NET'
};

function signed(value: number | null, digits = 2): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return `${value > 0 ? '+' : ''}${value.toFixed(digits)}`;
}

function intervalText(interval: ConfidenceInterval | null, unit: string): string {
  if (!interval) return '95% CI: недостаточно данных';
  return `95% CI [${signed(interval.low)}; ${signed(interval.high)}] ${unit}`;
}

function dateTime(timestamp: number): string {
  return new Date(timestamp).toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function SummaryCard({ label, value, detail, tone = 'default' }: {
  label: string;
  value: string;
  detail: string;
  tone?: 'default' | 'positive' | 'negative' | 'warning';
}) {
  return (
    <div className="border border-zinc-800/60 bg-zinc-900/30 rounded-lg p-3.5 min-w-0">
      <div className="text-[9px] uppercase tracking-widest font-bold text-zinc-500 mb-1.5">{label}</div>
      <div className={cn(
        'text-lg font-black font-mono break-words',
        tone === 'positive' && 'text-emerald-400',
        tone === 'negative' && 'text-red-400',
        tone === 'warning' && 'text-amber-400',
        tone === 'default' && 'text-zinc-100'
      )}>{value}</div>
      <div className="text-[10px] leading-relaxed text-zinc-500 mt-1 break-words">{detail}</div>
    </div>
  );
}

export function StrategyValidationPanel({ refreshSignal = 0 }: { refreshSignal?: number }) {
  const [report, setReport] = useState<StrategyValidationReport | null>(null);
  const [selectedKey, setSelectedKey] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    fetch('/api/analytics/strategy-validation', { signal: controller.signal })
      .then(async response => {
        const body = await response.json();
        if (!response.ok || !body.success || !body.report) throw new Error(body.error || `HTTP ${response.status}`);
        setReport(body.report as StrategyValidationReport);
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

  const validationMetrics = cohort
    ? (cohort.verdictBasis === 'WALK_FORWARD_STITCHED_OOS'
      ? cohort.walkForward.stitchedOutOfSample
      : cohort.chronologicalHoldout.outOfSample)
    : null;
  const verdictMeta = cohort ? VERDICT_META[cohort.verdict] : null;

  return (
    <section className="bg-zinc-950 border border-zinc-800/60 rounded-xl p-4 md:p-6 space-y-5">
      <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-5 h-5 text-indigo-400 shrink-0" />
            <h3 className="text-base font-bold text-zinc-100">Проверка устойчивости стратегии</h3>
          </div>
          <p className="text-xs text-zinc-400 mt-1.5 leading-relaxed">
            Чистое ожидание после сохранённых издержек, хронологический holdout, 95% bootstrap-интервалы,
            просадка и expanding-window walk-forward.
          </p>
        </div>
        <div className="text-[10px] text-zinc-500 font-mono shrink-0">
          {report ? `Расчёт: ${dateTime(Date.parse(report.generatedAt))}` : 'Read-only расчёт'}
        </div>
      </div>

      <div className="flex items-start gap-2.5 rounded-lg border border-indigo-500/20 bg-indigo-500/5 p-3 text-[11px] leading-relaxed text-indigo-200/80">
        <Info className="w-4 h-4 mt-0.5 shrink-0 text-indigo-400" />
        <p>
          Holdout здесь является хронологическим proxy, а не доказанным независимым OOS: прошлое использование
          этих данных для настройки невозможно исключить задним числом. Walk-forward только оценивает сохранённые
          результаты и не оптимизирует параметры. Панель не меняет правила, риски или автопилот.
        </p>
      </div>

      {loading && (
        <div className="py-10 text-center text-xs text-zinc-500 flex items-center justify-center gap-2">
          <RefreshCw className="w-4 h-4 animate-spin" /> Расчёт проверочных выборок…
        </div>
      )}

      {!loading && error && (
        <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-4 text-xs text-red-300 flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
          <span>Не удалось получить проверку устойчивости: {error}</span>
        </div>
      )}

      {!loading && !error && report && report.cohorts.length === 0 && (
        <div className="py-8 text-center space-y-2">
          <Database className="w-7 h-7 mx-auto text-zinc-600" />
          <p className="text-sm font-semibold text-zinc-300">Нет пригодных закрытых сделок</p>
          <p className="text-xs text-zinc-500 max-w-xl mx-auto leading-relaxed">
            Нужны операционные paper/real-сделки с сохранённым числовым NET, положительной маржой и временем закрытия.
            Отсутствующий PnL не заменяется нулём или значением из процента.
          </p>
        </div>
      )}

      {!loading && !error && report && cohort && validationMetrics && verdictMeta && (
        <>
          <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_auto] gap-3 items-end">
            <label className="block min-w-0">
              <span className="block text-[10px] uppercase tracking-widest font-bold text-zinc-500 mb-1.5">
                Однородная когорта
              </span>
              <select
                aria-label="Когорта проверки стратегии"
                value={cohort.key}
                onChange={event => setSelectedKey(event.target.value)}
                className="w-full bg-zinc-900 border border-zinc-700 rounded-lg px-3 py-2.5 text-xs text-zinc-200 outline-none focus:border-indigo-500"
              >
                {report.cohorts.map(item => (
                  <option key={item.key} value={item.key}>
                    {item.market === 'REAL' ? 'REAL' : 'PAPER'} · {item.configVersion} · издержки v{item.costModelVersion ?? '—'} · выход v{item.exitLogicVersion ?? '—'} · N={item.all.sampleSize}
                  </option>
                ))}
              </select>
            </label>
            <div className="text-[10px] text-zinc-500 xl:text-right leading-relaxed">
              {dateTime(cohort.firstCloseTime)} — {dateTime(cohort.lastCloseTime)}<br />
              Фильтры периода выше не меняют эту полную когорту.
            </div>
          </div>

          <div className="flex flex-wrap gap-1.5">
            {Object.entries(cohort.pnlSources).map(([source, count]) => (
              <span key={source} className="text-[9px] uppercase tracking-wider font-bold px-2 py-1 rounded border border-zinc-700 bg-zinc-900 text-zinc-400">
                {SOURCE_LABELS[source] || source}: {count}
              </span>
            ))}
          </div>

          <div className={cn('rounded-lg border p-3.5', verdictMeta.className)}>
            <div className="text-xs font-black uppercase tracking-wider">{verdictMeta.label}</div>
            <p className="text-[11px] mt-1 opacity-80 leading-relaxed">{verdictMeta.description}</p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-3">
            <SummaryCard
              label="Ожидание NET / сделку"
              value={`${signed(validationMetrics.expectancyUsd)} USDT`}
              detail={intervalText(validationMetrics.expectancyCI95, 'USDT')}
              tone={validationMetrics.expectancyUsd > 0 ? 'positive' : validationMetrics.expectancyUsd < 0 ? 'negative' : 'default'}
            />
            <SummaryCard
              label="Доходность на маржу"
              value={`${signed(validationMetrics.expectancyReturnOnMarginPct)}%`}
              detail={intervalText(validationMetrics.returnOnMarginCI95, '%')}
              tone={(validationMetrics.expectancyReturnOnMarginPct || 0) > 0 ? 'positive' : (validationMetrics.expectancyReturnOnMarginPct || 0) < 0 ? 'negative' : 'default'}
            />
            <SummaryCard
              label="Проверочная выборка"
              value={`${validationMetrics.sampleSize} сделок`}
              detail={cohort.verdictBasis === 'WALK_FORWARD_STITCHED_OOS' ? 'Сшитые non-overlap OOS-окна' : 'Последние 30% хронологии'}
            />
            <SummaryCard
              label="Максимальная просадка"
              value={`${validationMetrics.maxDrawdownUsd > 0 ? '−' : ''}${validationMetrics.maxDrawdownUsd.toFixed(2)} USDT`}
              detail="По закрытому NET. % не вычисляется без достоверной equity-базы."
              tone="warning"
            />
            <SummaryCard
              label="Profit Factor"
              value={validationMetrics.profitFactor === null ? '—' : validationMetrics.profitFactor.toFixed(2)}
              detail={`W ${validationMetrics.wins} / L ${validationMetrics.losses} / 0: ${validationMetrics.breakeven}`}
            />
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="border border-zinc-800/60 rounded-lg overflow-hidden">
              <div className="px-4 py-3 border-b border-zinc-800/60">
                <h4 className="text-xs font-bold text-zinc-300 uppercase tracking-wider">Хронологический holdout 70/30</h4>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[430px] text-xs">
                  <thead className="text-[9px] uppercase tracking-wider text-zinc-500 bg-zinc-900/30">
                    <tr><th className="text-left p-3">Выборка</th><th className="text-right p-3">N</th><th className="text-right p-3">NET/сделку</th><th className="text-right p-3">Просадка</th></tr>
                  </thead>
                  <tbody className="font-mono">
                    <tr className="border-t border-zinc-800/40"><td className="p-3 font-sans text-zinc-400">Train / первые 70%</td><td className="p-3 text-right">{cohort.chronologicalHoldout.train.sampleSize}</td><td className="p-3 text-right">{signed(cohort.chronologicalHoldout.train.expectancyUsd)}</td><td className="p-3 text-right">{cohort.chronologicalHoldout.train.maxDrawdownUsd.toFixed(2)}</td></tr>
                    <tr className="border-t border-zinc-800/40"><td className="p-3 font-sans text-zinc-400">Holdout / последние 30%</td><td className="p-3 text-right">{cohort.chronologicalHoldout.outOfSample.sampleSize}</td><td className="p-3 text-right">{signed(cohort.chronologicalHoldout.outOfSample.expectancyUsd)}</td><td className="p-3 text-right">{cohort.chronologicalHoldout.outOfSample.maxDrawdownUsd.toFixed(2)}</td></tr>
                  </tbody>
                </table>
              </div>
            </div>

            <div className="border border-zinc-800/60 rounded-lg p-4 space-y-3">
              <h4 className="text-xs font-bold text-zinc-300 uppercase tracking-wider">Контроль качества выборки</h4>
              <div className="grid grid-cols-2 gap-x-4 gap-y-2 text-[11px]">
                <span className="text-zinc-500">Входных записей</span><span className="text-right font-mono text-zinc-300">{report.exclusions.inputTrades}</span>
                <span className="text-zinc-500">Пригодных сделок</span><span className="text-right font-mono text-zinc-300">{report.exclusions.eligibleTrades}</span>
                <span className="text-zinc-500">Нет сохранённого NET</span><span className="text-right font-mono text-zinc-300">{report.exclusions.missingNetPnl}</span>
                <span className="text-zinc-500">Нет маржи / времени</span><span className="text-right font-mono text-zinc-300">{report.exclusions.missingMargin + report.exclusions.missingCloseTime}</span>
                <span className="text-zinc-500">Seed / неоперационные</span><span className="text-right font-mono text-zinc-300">{report.exclusions.nonOperational}</span>
                <span className="text-zinc-500">Дубликаты / без ID</span><span className="text-right font-mono text-zinc-300">{report.exclusions.duplicateTradeIds + report.exclusions.missingTradeId}</span>
              </div>
              <p className="text-[10px] text-zinc-600 leading-relaxed border-t border-zinc-800/60 pt-2">
                Исключения относятся ко всему отчёту, а не только к выбранной когорте. Убыточные и ручные закрытия
                с достоверным NET не удаляются ради улучшения статистики.
              </p>
            </div>
          </div>

          <div className="border border-zinc-800/60 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-zinc-800/60 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <h4 className="text-xs font-bold text-zinc-300 uppercase tracking-wider">Walk-forward: expanding train → следующий test</h4>
                <p className="text-[10px] text-zinc-500 mt-1">Минимум train {cohort.walkForward.minTrainTrades}, test {cohort.walkForward.minTestTrades}. Параметры не переобучаются.</p>
              </div>
              <span className="text-[10px] font-mono text-zinc-500 shrink-0">
                + окон: {cohort.walkForward.positiveTestFolds} / − окон: {cohort.walkForward.negativeTestFolds}
              </span>
            </div>
            {cohort.walkForward.folds.length === 0 ? (
              <div className="p-4 text-xs text-zinc-500">
                Недостаточно сделок для walk-forward. Нужны минимум {cohort.walkForward.minTrainTrades + cohort.walkForward.minTestTrades} наблюдений в однородной когорте.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[850px] text-xs">
                  <thead className="text-[9px] uppercase tracking-wider text-zinc-500 bg-zinc-900/30">
                    <tr>
                      <th className="text-left p-3">Окно</th><th className="text-right p-3">Train N</th><th className="text-right p-3">Test N</th>
                      <th className="text-right p-3">Train NET/сделку</th><th className="text-right p-3">Test NET/сделку</th>
                      <th className="text-right p-3">Test 95% CI</th><th className="text-right p-3">Test DD</th><th className="text-left p-3">Test период</th>
                    </tr>
                  </thead>
                  <tbody className="font-mono">
                    {cohort.walkForward.folds.map(fold => (
                      <tr key={fold.fold} className="border-t border-zinc-800/40 text-zinc-300">
                        <td className="p-3">WF-{fold.fold}</td>
                        <td className="p-3 text-right">{fold.train.sampleSize}</td>
                        <td className="p-3 text-right">{fold.test.sampleSize}</td>
                        <td className="p-3 text-right">{signed(fold.train.expectancyUsd)}</td>
                        <td className={cn('p-3 text-right font-bold', fold.test.expectancyUsd > 0 ? 'text-emerald-400' : fold.test.expectancyUsd < 0 ? 'text-red-400' : 'text-zinc-400')}>{signed(fold.test.expectancyUsd)}</td>
                        <td className="p-3 text-right text-[10px]">{fold.test.expectancyCI95 ? `${signed(fold.test.expectancyCI95.low)} … ${signed(fold.test.expectancyCI95.high)}` : '—'}</td>
                        <td className="p-3 text-right">{fold.test.maxDrawdownUsd.toFixed(2)}</td>
                        <td className="p-3 text-[10px] text-zinc-500">{dateTime(fold.testFromCloseTime)} — {dateTime(fold.testToCloseTime)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
}

export default StrategyValidationPanel;
