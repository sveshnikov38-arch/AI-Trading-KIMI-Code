import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Database, GitBranch, Info, RefreshCw, ShieldCheck } from 'lucide-react';
import { cn } from '../lib/utils';

interface ConfidenceInterval {
  low: number;
  high: number;
}

interface LearningMetrics {
  sampleSize: number;
  netPnlUsd: number;
  expectancyUsd: number;
  expectancyCI95: ConfidenceInterval | null;
  maxDrawdownUsd: number;
}

interface LearningFold {
  fold: number;
  test: LearningMetrics;
}

interface LearningCandidate {
  id: string;
  lifecycleStatus: 'CANDIDATE' | 'SUPERSEDED';
  ruleFamilyId: string;
  ruleVersion: number;
  parentRuleId?: string;
  createdAt: number;
  updatedAt: number;
  evidence: {
    configVersion: string;
    costModelVersion: number | null;
    exitLogicVersion: number | null;
    cellKey: string;
    direction: 'POSITIVE' | 'NEGATIVE';
    sampleSize: number;
    firstCloseTime: number;
    lastCloseTime: number;
    activation: 'MANUAL_ONLY';
    isStrictIndependentOos: false;
    outOfSample: LearningMetrics;
    walkForward: {
      folds: LearningFold[];
      positiveTestFolds: number;
      negativeTestFolds: number;
    };
  };
}

interface LearningSample {
  id: string;
  closeTime: number;
  pnl: number;
  initialAmount: number;
  configVersion: string;
  cellKey: string;
  market: 'PAPER';
}

interface LearningRun {
  inputTrades: number;
  eligiblePaperTrades: number;
  newSamples: number;
  updatedSamples: number;
  excludedRealTrades: number;
  excludedUnclean: number;
  evaluatedGroups: number;
  createdCandidates: number;
}

interface LearningStatus {
  updatedAt: number | null;
  lastRunAt: number | null;
  lastRun: LearningRun | null;
  journalSamples: number;
  recentSamples: LearningSample[];
  currentCandidates: number;
  versions: LearningCandidate[];
  methodology: {
    market: 'PAPER_ONLY';
    strictIndependentOos: false;
    automaticActivation: false;
    affectsTradingDecisions: false;
  };
}

function signed(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return `${value > 0 ? '+' : ''}${value.toFixed(2)}`;
}

function dateTime(timestamp: number | null): string {
  if (!timestamp) return 'Ещё не запускалось';
  return new Date(timestamp).toLocaleString('ru-RU', {
    day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit'
  });
}

function Summary({ label, value, detail }: { label: string; value: string; detail: string }) {
  return (
    <div className="min-w-0 rounded-lg border border-zinc-800/60 bg-zinc-900/30 p-3.5">
      <div className="text-[9px] font-bold uppercase tracking-widest text-zinc-500">{label}</div>
      <div className="mt-1.5 whitespace-nowrap font-mono text-[clamp(0.6875rem,3.5vw,1.125rem)] font-black leading-snug tracking-tight text-zinc-100">{value}</div>
      <div className="mt-1 text-[10px] leading-relaxed text-zinc-500">{detail}</div>
    </div>
  );
}

export function VirtualRuleLearningPanel({ refreshSignal = 0 }: { refreshSignal?: number }) {
  const [status, setStatus] = useState<LearningStatus | null>(null);
  const [selectedId, setSelectedId] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    fetch('/api/virtual-rule-learning/status', { signal: controller.signal })
      .then(async response => {
        const body = await response.json();
        if (!response.ok || !body.success || !body.data) throw new Error(body.error || `HTTP ${response.status}`);
        setStatus(body.data as LearningStatus);
      })
      .catch(reason => {
        if (reason?.name !== 'AbortError') setError(String(reason?.message || reason));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [refreshSignal]);

  const selected = useMemo(() => {
    const versions = status?.versions || [];
    return versions.find(rule => rule.id === selectedId) || versions[0] || null;
  }, [status, selectedId]);

  return (
    <section className="min-w-0 space-y-5 rounded-xl border border-zinc-800/60 bg-zinc-950 p-4 md:p-6">
      <div className="flex flex-col justify-between gap-4 lg:flex-row lg:items-start">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <GitBranch className="h-5 w-5 shrink-0 text-violet-400" />
            <h3 className="text-base font-bold text-zinc-100">Непрерывное обучение на PAPER</h3>
          </div>
          <p className="mt-1.5 text-xs leading-relaxed text-zinc-400">
            Durable-журнал закрытых сделок и версии правил-кандидатов с хронологической проверкой.
          </p>
        </div>
        <div className="shrink-0 font-mono text-[10px] text-zinc-500">
          Последний цикл: {dateTime(status?.lastRunAt || null)}
        </div>
      </div>

      <div className="flex items-start gap-2.5 rounded-lg border border-violet-500/20 bg-violet-500/5 p-3 text-[11px] leading-relaxed text-violet-200/80">
        <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-violet-400" />
        <p>
          Используются только PAPER и сохранённый NET. Кандидаты создаются со статусом CANDIDATE,
          старые версии становятся SUPERSEDED. Активация — MANUAL_ONLY; торговые решения, риски,
          пороги и автопилот этот контур не меняет. Это хронологический OOS proxy, не независимое доказательство.
        </p>
      </div>

      {loading && (
        <div className="flex items-center justify-center gap-2 py-10 text-xs text-zinc-500">
          <RefreshCw className="h-4 w-4 animate-spin" /> Чтение журнала обучения…
        </div>
      )}
      {error && !loading && (
        <div className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-300">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> {error}
        </div>
      )}

      {status && !loading && !error && (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Summary label="PAPER-журнал" value={String(status.journalSamples)} detail="Уникальные compact samples; REAL исключены" />
            <Summary label="Кандидаты" value={String(status.currentCandidates)} detail="Текущие версии, не активные правила" />
            <Summary label="История версий" value={String(status.versions.length)} detail="CANDIDATE + SUPERSEDED без потери lineage" />
            <Summary
              label="Последний цикл"
              value={status.lastRun ? `+${status.lastRun.newSamples} / ~${status.lastRun.updatedSamples}` : '—'}
              detail={status.lastRun ? `Новые / обновлённые; групп: ${status.lastRun.evaluatedGroups}` : 'Ожидание catch-up'}
            />
          </div>

          {status.lastRun && (
            <div className="flex flex-wrap gap-x-4 gap-y-1.5 rounded-lg border border-zinc-800/50 bg-zinc-900/20 p-3 font-mono text-[10px] text-zinc-500">
              <span>Вход: {status.lastRun.inputTrades}</span>
              <span>PAPER eligible: {status.lastRun.eligiblePaperTrades}</span>
              <span>REAL excluded: {status.lastRun.excludedRealTrades}</span>
              <span>Unclean excluded: {status.lastRun.excludedUnclean}</span>
              <span>Новых кандидатов: {status.lastRun.createdCandidates}</span>
            </div>
          )}

          {status.versions.length === 0 ? (
            <div className="rounded-lg border border-zinc-800/60 bg-zinc-900/20 p-5 text-xs leading-relaxed text-zinc-500">
              Кандидатов пока нет. Это нормальное fail-closed состояние: нужны минимум два WF fold,
              30 stitched OOS наблюдений, однозначный знак 95% CI и согласие большинства проверочных окон.
            </div>
          ) : (
            <div className="grid min-w-0 grid-cols-1 gap-4 xl:grid-cols-12">
              <div className="min-w-0 space-y-2 xl:col-span-4">
                <h4 className="text-[10px] font-bold uppercase tracking-widest text-zinc-500">Версии кандидатов</h4>
                <div className="max-h-[430px] space-y-2 overflow-y-auto pr-1">
                  {status.versions.map(rule => (
                    <button
                      key={rule.id}
                      type="button"
                      onClick={() => setSelectedId(rule.id)}
                      className={cn(
                        'w-full min-w-0 rounded-lg border p-3 text-left transition-colors',
                        selected?.id === rule.id
                          ? 'border-violet-500/40 bg-violet-500/10'
                          : 'border-zinc-800/60 bg-zinc-900/30 hover:border-zinc-700'
                      )}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-mono text-xs font-bold text-zinc-200">v{rule.ruleVersion}</span>
                        <span className={cn(
                          'rounded px-1.5 py-0.5 font-mono text-[9px] font-bold',
                          rule.lifecycleStatus === 'CANDIDATE'
                            ? 'bg-amber-500/10 text-amber-300'
                            : 'bg-zinc-800 text-zinc-500'
                        )}>{rule.lifecycleStatus}</span>
                      </div>
                      <div className="mt-2 break-all text-[11px] leading-relaxed text-zinc-300">{rule.evidence.cellKey}</div>
                      <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 font-mono text-[9px] text-zinc-500">
                        <span className={rule.evidence.direction === 'POSITIVE' ? 'text-emerald-400' : 'text-red-400'}>
                          {rule.evidence.direction}
                        </span>
                        <span>OOS N={rule.evidence.outOfSample.sampleSize}</span>
                        <span>{dateTime(rule.updatedAt)}</span>
                      </div>
                    </button>
                  ))}
                </div>
              </div>

              {selected && (
                <div className="min-w-0 space-y-4 rounded-lg border border-zinc-800/60 bg-zinc-900/20 p-4 xl:col-span-8">
                  <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-start">
                    <div className="min-w-0">
                      <div className="text-sm font-bold text-zinc-100">Доказательства версии v{selected.ruleVersion}</div>
                      <div className="mt-1 break-all font-mono text-[10px] text-zinc-500">{selected.id}</div>
                    </div>
                    <span className="self-start rounded border border-amber-500/20 bg-amber-500/10 px-2 py-1 font-mono text-[9px] font-bold text-amber-300">
                      {selected.evidence.activation} · НЕ В ТОРГОВЛЕ
                    </span>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 2xl:grid-cols-4">
                    <Summary label="Stitched OOS" value={String(selected.evidence.outOfSample.sampleSize)} detail={`Всего в группе: ${selected.evidence.sampleSize}`} />
                    <Summary label="Ожидание NET" value={`${signed(selected.evidence.outOfSample.expectancyUsd)} USDT`} detail={`Суммарный OOS NET: ${signed(selected.evidence.outOfSample.netPnlUsd)}`} />
                    <Summary
                      label="95% CI"
                      value={selected.evidence.outOfSample.expectancyCI95
                        ? `[${signed(selected.evidence.outOfSample.expectancyCI95.low)}; ${signed(selected.evidence.outOfSample.expectancyCI95.high)}]`
                        : '—'}
                      detail="Знак интервала обязан подтверждать направление"
                    />
                    <Summary
                      label="WF folds"
                      value={String(selected.evidence.walkForward.folds.length)}
                      detail={`Положительных: ${selected.evidence.walkForward.positiveTestFolds}; отрицательных: ${selected.evidence.walkForward.negativeTestFolds}`}
                    />
                  </div>

                  <div className="grid grid-cols-1 gap-2 rounded-lg border border-zinc-800/50 p-3 font-mono text-[10px] text-zinc-500 sm:grid-cols-3">
                    <span className="break-all">Config: {selected.evidence.configVersion}</span>
                    <span>Cost model: {selected.evidence.costModelVersion ?? 'UNVERSIONED'}</span>
                    <span>Exit logic: {selected.evidence.exitLogicVersion ?? 'UNVERSIONED'}</span>
                  </div>

                  <div className="space-y-2">
                    <h5 className="text-[10px] font-bold uppercase tracking-widest text-zinc-500">Проверочные окна</h5>
                    {selected.evidence.walkForward.folds.map(fold => (
                      <div key={fold.fold} className="flex flex-wrap items-center justify-between gap-2 rounded border border-zinc-800/40 bg-zinc-950/60 px-3 py-2 font-mono text-[10px]">
                        <span className="text-zinc-400">Fold {fold.fold} · test N={fold.test.sampleSize}</span>
                        <span className={fold.test.expectancyUsd > 0 ? 'text-emerald-400' : fold.test.expectancyUsd < 0 ? 'text-red-400' : 'text-zinc-400'}>
                          E[NET] {signed(fold.test.expectancyUsd)} USDT
                        </span>
                      </div>
                    ))}
                  </div>
                  <p className="text-[10px] leading-relaxed text-zinc-500">
                    NET уже включает сохранённые издержки; повторное вычитание не выполняется.
                    Строгий независимый OOS: нет. Просадка этой OOS цепочки: {selected.evidence.outOfSample.maxDrawdownUsd.toFixed(2)} USDT.
                  </p>
                </div>
              )}
            </div>
          )}

          <div className="min-w-0 space-y-3">
            <div className="flex items-center gap-2">
              <Database className="h-4 w-4 text-zinc-500" />
              <h4 className="text-[10px] font-bold uppercase tracking-widest text-zinc-500">Последние compact samples</h4>
            </div>
            {status.recentSamples.length === 0 ? (
              <div className="text-xs text-zinc-600">Журнал пуст. Закрытые PAPER-сделки появятся после durable catch-up.</div>
            ) : (
              <div className="max-w-full overflow-x-auto rounded-lg border border-zinc-800/50">
                <table className="w-full min-w-[620px] border-collapse text-left font-mono text-[10px]">
                  <thead className="bg-zinc-900/60 text-zinc-500">
                    <tr>
                      <th className="px-3 py-2 font-medium">Закрытие</th>
                      <th className="px-3 py-2 font-medium">Ячейка</th>
                      <th className="px-3 py-2 font-medium">Config</th>
                      <th className="px-3 py-2 text-right font-medium">NET</th>
                      <th className="px-3 py-2 text-right font-medium">NET / margin</th>
                    </tr>
                  </thead>
                  <tbody>
                    {status.recentSamples.slice(0, 10).map(sample => (
                      <tr key={sample.id} className="border-t border-zinc-800/40 text-zinc-400">
                        <td className="whitespace-nowrap px-3 py-2">{dateTime(sample.closeTime)}</td>
                        <td className="px-3 py-2">{sample.cellKey}</td>
                        <td className="px-3 py-2">{sample.configVersion}</td>
                        <td className={cn('whitespace-nowrap px-3 py-2 text-right', sample.pnl > 0 ? 'text-emerald-400' : sample.pnl < 0 ? 'text-red-400' : 'text-zinc-400')}>
                          {signed(sample.pnl)} USDT
                        </td>
                        <td className="whitespace-nowrap px-3 py-2 text-right">{signed((sample.pnl / sample.initialAmount) * 100)}%</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="flex items-start gap-2 text-[10px] leading-relaxed text-zinc-600">
            <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>Панель и API доступны только для чтения. Здесь нет активации, оптимизации параметров или отправки ордеров.</span>
          </div>
        </>
      )}
    </section>
  );
}
