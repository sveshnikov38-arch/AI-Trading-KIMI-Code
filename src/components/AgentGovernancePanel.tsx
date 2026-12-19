import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  GitBranch,
  Info,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  X
} from 'lucide-react';
import { cn } from '../lib/utils';

type LifecycleStatus = 'CANDIDATE' | 'SHADOW' | 'ACTIVE' | 'REJECTED' | 'SUPERSEDED' | 'ARCHIVED';
type ProposalStatus = 'PENDING_MANUAL_REVIEW' | 'APPLIED' | 'REJECTED' | 'ROLLED_BACK';

interface ConfidenceInterval { low: number; high: number }
interface ExecutionContract {
  version: number;
  scope: {
    symbol: string;
    side: 'LONG' | 'SHORT';
    signalFamily: string;
    marketRegime: string;
    market: 'PAPER' | 'REAL';
    marketType: 'SPOT' | 'FUTURES';
    timeframe: string;
  };
  action: { type: 'SCORE_BONUS' | 'SCORE_PENALTY'; points: 1 };
}
interface Candidate {
  id: string;
  title?: string;
  text?: string;
  lifecycleStatus: LifecycleStatus;
  status?: string;
  ruleFamilyId: string;
  ruleVersion: number;
  executable: boolean;
  executionContract?: ExecutionContract;
  evidence?: {
    sampleSize?: number;
    coveragePct?: number;
    expectancyCI95?: ConfidenceInterval;
    agentContributionDeltaCI95?: ConfidenceInterval;
    causalClaim?: string;
  };
}
interface Proposal {
  id: string;
  action: 'KEEP' | 'RETEST' | 'PROPOSE_ARCHIVE' | 'PROPOSE_UNARCHIVE' | 'PROPOSE_SUPERSEDE' | 'INSUFFICIENT_DATA';
  originalAction?: string;
  source: string;
  targetRuleId?: string;
  candidateRule?: { id: string; agent?: string; text?: string };
  reason: string;
  status: ProposalStatus;
  createdAt: number;
  updatedAt: number;
  evidence?: { sampleSize: number; coveragePct: number; expectancyCI95: ConfidenceInterval | null };
}
interface Activation {
  id: string;
  ruleId: string;
  ruleVersion: number;
  status: 'APPLIED' | 'ROLLED_BACK';
  activatedAt: number;
  activatedBy: string;
}
interface AgentStatus {
  id: string;
  nameRu: string;
  legacyAliases: string[];
  capabilities: string[];
  executionAuthority: string;
  failureMode: string;
  evidenceMode: string;
  runtimeIntegration: string;
  ruleSet: {
    version: string;
    ruleSetHash: string;
    activeRuleIds: string[];
    boundAt: number;
  };
  activeRules: Array<{
    id: string;
    text?: string;
    lifecycleStatus: LifecycleStatus;
    ruleFamilyId?: string;
    ruleVersion?: number;
    executionContract?: ExecutionContract;
  }>;
  candidates: Candidate[];
  learning: null | {
    journalSamples: number;
    completeSamples: number;
    coveragePct: number;
    lastRunAt: number | null;
    currentCandidates: number;
    methodology?: { causalClaim?: string; evidence?: string };
  };
  lifecycleObservation: null | {
    observationCount: number;
    pendingCount: number;
    latestAt: number | null;
    latestAction: string | null;
  };
  activations: Activation[];
}
interface GovernanceSnapshot {
  cohort: { configVersion: string; costModelVersion: number; exitLogicVersion: number };
  agents: AgentStatus[];
  governance: {
    pendingProposals: number;
    proposals: Proposal[];
    activations: Activation[];
  };
  automaticActivation: false;
  realOrdersAuthorized: false;
}

const authorityLabels: Record<string, string> = {
  NONE: 'Без торговых полномочий',
  ENTRY_VOTE_ONLY: 'Только независимый голос входа',
  HARD_RISK_GUARDS_ONLY: 'Только неизменяемые hard-risk guards',
  DETERMINISTIC_EXIT_BASELINE: 'Детерминированный exit baseline',
  KNOWLEDGE_LIFECYCLE_COORDINATOR: 'Координатор жизненного цикла знаний',
  SOLE_FINAL_ENTRY_ARBITER: 'Единственный финальный арбитр входа'
};
const lifecycleLabels: Record<string, string> = {
  CANDIDATE: 'Кандидат', SHADOW: 'Shadow', ACTIVE: 'Активно', REJECTED: 'Отклонено',
  SUPERSEDED: 'Заменено', ARCHIVED: 'Архив'
};
const proposalActionLabels: Record<Proposal['action'], string> = {
  KEEP: 'Сохранить гипотезу', RETEST: 'Повторная проверка', PROPOSE_ARCHIVE: 'Предложение архивировать',
  PROPOSE_UNARCHIVE: 'Предложение на RETEST/SHADOW', PROPOSE_SUPERSEDE: 'Предложение замены', INSUFFICIENT_DATA: 'Недостаточно данных'
};

function number(value: number | null | undefined, digits = 1): string {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(digits) : '—';
}
function dateTime(value: number | null | undefined): string {
  if (!value) return '—';
  return new Date(value).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}
function interval(value: ConfidenceInterval | undefined): string {
  return value ? `[${number(value.low, 2)}; ${number(value.high, 2)}]` : '—';
}
function StatusBadge({ status }: { status: string }) {
  return <span className={cn(
    'shrink-0 rounded border px-1.5 py-0.5 font-mono text-[9px] font-bold',
    status === 'ACTIVE' || status === 'APPLIED' ? 'border-emerald-500/25 bg-emerald-500/10 text-emerald-300' :
      status === 'CANDIDATE' || status === 'SHADOW' || status === 'PENDING_MANUAL_REVIEW' ? 'border-amber-500/25 bg-amber-500/10 text-amber-300' :
        status === 'REJECTED' || status === 'ARCHIVED' ? 'border-rose-500/25 bg-rose-500/10 text-rose-300' :
          'border-zinc-700 bg-zinc-900 text-zinc-400'
  )}>{lifecycleLabels[status] || status}</span>;
}

export function AgentGovernancePanel({ refreshSignal = 0, onChanged }: { refreshSignal?: number; onChanged?: () => void }) {
  const [snapshot, setSnapshot] = useState<GovernanceSnapshot | null>(null);
  const [openAgent, setOpenAgent] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    try {
      const response = await fetch('/api/agent-governance/status', { headers: { Accept: 'application/json' }, signal });
      const body = await response.json();
      if (!response.ok || !body.success || !body.data) throw new Error(body.error || `HTTP ${response.status}`);
      setSnapshot(body.data as GovernanceSnapshot);
    } catch (reason: any) {
      if (reason?.name !== 'AbortError') setError(String(reason?.message || reason));
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load, refreshSignal]);

  const mutate = async (key: string, path: string, confirmation: string, success: string) => {
    if (!window.confirm(confirmation)) return;
    setBusy(key);
    setError(null);
    setFeedback(null);
    try {
      const response = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ confirmed: true, actor: 'manual-operator' })
      });
      const body = await response.json();
      if (!response.ok || !body.success) throw new Error(body.error || `HTTP ${response.status}`);
      setFeedback(success);
      if (onChanged) onChanged();
      else await load();
    } catch (reason: any) {
      setError(String(reason?.message || reason));
    } finally {
      setBusy(null);
    }
  };

  const pending = snapshot?.governance.proposals.filter(proposal => proposal.status === 'PENDING_MANUAL_REVIEW') || [];
  const reviewed = snapshot?.governance.proposals.filter(proposal => proposal.status !== 'PENDING_MANUAL_REVIEW') || [];

  return (
    <section className="min-w-0 space-y-5 rounded-xl border border-zinc-800/60 bg-zinc-950 p-4 md:p-6" aria-labelledby="agent-governance-title">
      <div className="flex flex-col justify-between gap-4 lg:flex-row lg:items-start">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Bot className="h-5 w-5 shrink-0 text-cyan-400" />
            <h3 id="agent-governance-title" className="text-base font-bold text-zinc-100">Агенты и управление правилами</h3>
          </div>
          <p className="mt-1.5 max-w-3xl text-xs leading-relaxed text-zinc-400">
            Девять независимых функциональных ролей, версионированные RuleSet и единый lifecycle через Архивариуса.
            Только ручная активация исполняемых кандидатов; REAL-ордера этой панелью не авторизуются.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          disabled={loading || busy !== null}
          className="inline-flex min-h-11 shrink-0 cursor-pointer items-center justify-center gap-2 self-start rounded-lg border border-zinc-700 px-3 text-xs font-bold text-zinc-300 transition-colors hover:border-cyan-500/40 hover:text-cyan-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <RefreshCw className={cn('h-4 w-4', loading && 'animate-spin')} /> Обновить
        </button>
      </div>

      <div className="flex items-start gap-2.5 rounded-lg border border-cyan-500/20 bg-cyan-500/5 p-3 text-[11px] leading-relaxed text-cyan-100/80">
        <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-cyan-400" />
        <p>
          Кандидат требует N≥30, coverage 100%, CI95 без пересечения нуля и валидный execution contract.
          Активный контракт меняет score не более чем на 1 пункт в точной когорте; он не создаёт блокировку,
          голос арбитра и не меняет SL, DCA или hard-risk лимиты. Observational evidence не доказывает причинность.
        </p>
      </div>

      {feedback && <div role="status" className="flex items-center gap-2 rounded-lg border border-emerald-500/25 bg-emerald-500/10 p-3 text-xs text-emerald-300"><Check className="h-4 w-4" />{feedback}</div>}
      {error && <div role="alert" className="flex items-start gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-300"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />{error}</div>}
      {loading && !snapshot && <div className="flex items-center justify-center gap-2 py-10 text-xs text-zinc-500"><RefreshCw className="h-4 w-4 animate-spin" />Чтение durable-журналов и RuleSet…</div>}

      {snapshot && (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            {[
              ['Роли', String(snapshot.agents.length), '9 функциональных; SYSTEM_FALLBACK не обучается'],
              ['Ожидают проверки', String(snapshot.governance.pendingProposals), 'Автоматическая мутация запрещена'],
              ['Config cohort', snapshot.cohort.configVersion, `Cost ${snapshot.cohort.costModelVersion} · Exit ${snapshot.cohort.exitLogicVersion}`],
              ['Активация', 'MANUAL_ONLY', 'Подтверждение, lineage и откат обязательны']
            ].map(([label, value, detail]) => (
              <div key={label} className="min-w-0 border-b border-zinc-800/70 pb-3">
                <div className="text-[9px] font-bold uppercase tracking-widest text-zinc-500">{label}</div>
                <div className="mt-1.5 break-all font-mono text-sm font-bold text-zinc-100">{value}</div>
                <div className="mt-1 text-[10px] leading-relaxed text-zinc-500">{detail}</div>
              </div>
            ))}
          </div>

          <div className="overflow-hidden rounded-lg border border-zinc-800/60">
            <div className="border-b border-zinc-800/60 bg-zinc-900/30 px-4 py-3">
              <h4 className="text-[10px] font-bold uppercase tracking-widest text-zinc-400">Реестр и RuleSet</h4>
            </div>
            <div className="divide-y divide-zinc-800/60">
              {snapshot.agents.map(agent => {
                const open = openAgent === agent.id;
                const candidateCount = agent.candidates.filter(candidate => candidate.lifecycleStatus === 'CANDIDATE').length;
                return (
                  <article key={agent.id} className="min-w-0">
                    <button
                      type="button"
                      aria-expanded={open}
                      onClick={() => setOpenAgent(open ? null : agent.id)}
                      className="flex min-h-11 w-full cursor-pointer items-center gap-3 px-3 py-3 text-left transition-colors hover:bg-zinc-900/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-cyan-400 md:px-4"
                    >
                      {open ? <ChevronDown className="h-4 w-4 shrink-0 text-cyan-400" /> : <ChevronRight className="h-4 w-4 shrink-0 text-zinc-500" />}
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-xs font-bold text-zinc-200">{agent.nameRu}</span>
                        <span className="mt-1 block font-mono text-[9px] text-zinc-500">{agent.id} · {agent.ruleSet.version} · rules {agent.ruleSet.activeRuleIds.length}</span>
                      </span>
                      <span className="hidden max-w-56 truncate text-[10px] text-zinc-500 md:block">{authorityLabels[agent.executionAuthority] || agent.executionAuthority}</span>
                      <span className="shrink-0 font-mono text-[9px] text-amber-300">{candidateCount > 0 ? `${candidateCount} cand.` : agent.evidenceMode}</span>
                    </button>

                    {open && (
                      <div className="space-y-5 border-t border-zinc-800/50 bg-zinc-900/20 p-4 transition-opacity md:p-5">
                        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4">
                          <div><div className="text-[9px] uppercase tracking-widest text-zinc-500">Полномочия</div><div className="mt-1 text-[11px] leading-relaxed text-zinc-300">{authorityLabels[agent.executionAuthority] || agent.executionAuthority}</div></div>
                          <div><div className="text-[9px] uppercase tracking-widest text-zinc-500">Отказ</div><div className="mt-1 font-mono text-[11px] text-zinc-300">{agent.failureMode}</div></div>
                          <div><div className="text-[9px] uppercase tracking-widest text-zinc-500">Доказательства</div><div className="mt-1 font-mono text-[11px] text-zinc-300">N={agent.learning?.journalSamples ?? agent.lifecycleObservation?.observationCount ?? 0} · coverage {number(agent.learning?.coveragePct, 0)}%</div></div>
                          <div><div className="text-[9px] uppercase tracking-widest text-zinc-500">RuleSet SHA-256</div><div className="mt-1 break-all font-mono text-[10px] text-zinc-400">{agent.ruleSet.ruleSetHash}</div></div>
                        </div>
                        <div className="text-[10px] leading-relaxed text-zinc-500">
                          <span className="font-bold text-zinc-400">Возможности:</span> {agent.capabilities.join(' · ')}<br />
                          <span className="font-bold text-zinc-400">Legacy aliases:</span> {agent.legacyAliases.join(' · ')}<br />
                          <span className="font-bold text-zinc-400">Runtime:</span> {agent.runtimeIntegration}
                          {agent.lifecycleObservation && <> · Durable lifecycle events: {agent.lifecycleObservation.observationCount}; pending: {agent.lifecycleObservation.pendingCount}; последнее: {agent.lifecycleObservation.latestAction || '—'}</>}
                        </div>

                        <div className="space-y-2">
                          <h5 className="text-[10px] font-bold uppercase tracking-widest text-zinc-500">ACTIVE-правила роли</h5>
                          {agent.activeRules.length === 0 ? <p className="text-[11px] text-zinc-600">В собственном и GENERAL-scope этой роли пока нет active-правил.</p> : agent.activeRules.map(rule => (
                            <div key={rule.id} className="flex flex-col gap-2 border-b border-zinc-800/40 pb-2 text-[11px] sm:flex-row sm:items-start sm:justify-between">
                              <span className="min-w-0 break-words text-zinc-300"><span className="mr-2 font-mono text-zinc-500">{rule.id} v{rule.ruleVersion ?? 'legacy'}</span>{rule.text || 'Без текста'}</span>
                              <StatusBadge status={rule.lifecycleStatus} />
                            </div>
                          ))}
                        </div>

                        <div className="space-y-3">
                          <h5 className="text-[10px] font-bold uppercase tracking-widest text-zinc-500">Версии кандидатов</h5>
                          {agent.candidates.length === 0 ? <p className="text-[11px] leading-relaxed text-zinc-600">Кандидатов пока нет. Журнал продолжает накапливать естественную forward/OOS выборку без подмены отсутствующего NET нулём.</p> : agent.candidates.map(candidate => {
                            const contract = candidate.executionContract;
                            const ci = candidate.evidence?.expectancyCI95 || candidate.evidence?.agentContributionDeltaCI95;
                            const key = `activate:${agent.id}:${candidate.id}`;
                            return (
                              <div key={candidate.id} className="space-y-3 rounded-lg border border-zinc-800/60 bg-zinc-950/60 p-3.5">
                                <div className="flex flex-col justify-between gap-2 sm:flex-row sm:items-start">
                                  <div className="min-w-0"><div className="text-xs font-bold text-zinc-200">{candidate.title || candidate.id} · v{candidate.ruleVersion}</div><div className="mt-1 break-all font-mono text-[9px] text-zinc-500">{candidate.id} · {candidate.ruleFamilyId}</div></div>
                                  <StatusBadge status={candidate.lifecycleStatus} />
                                </div>
                                {candidate.text && <p className="text-[11px] leading-relaxed text-zinc-400">{candidate.text}</p>}
                                <div className="grid grid-cols-3 gap-2 font-mono text-[10px]">
                                  <div><span className="block text-zinc-600">N</span><span className="text-zinc-200">{candidate.evidence?.sampleSize ?? '—'}</span></div>
                                  <div><span className="block text-zinc-600">Coverage</span><span className="text-zinc-200">{number(candidate.evidence?.coveragePct, 0)}%</span></div>
                                  <div><span className="block text-zinc-600">CI95</span><span className="break-all text-zinc-200">{interval(ci)}</span></div>
                                </div>
                                {contract && <div className="break-words rounded border border-zinc-800/60 p-2.5 font-mono text-[9px] leading-relaxed text-zinc-500">
                                  {contract.scope.symbol} · {contract.scope.side} · {contract.scope.signalFamily} · {contract.scope.marketRegime} · {contract.scope.market}/{contract.scope.marketType} · TF {contract.scope.timeframe}<br />
                                  <span className={contract.action.type === 'SCORE_BONUS' ? 'text-emerald-400' : 'text-amber-300'}>{contract.action.type} {contract.action.type === 'SCORE_BONUS' ? '+' : '−'}{contract.action.points}</span> · contract v{contract.version}
                                </div>}
                                {candidate.lifecycleStatus === 'CANDIDATE' && candidate.executable && contract && (
                                  <button type="button" disabled={busy !== null} onClick={() => void mutate(key, `/api/agent-governance/agents/${agent.id}/candidates/${candidate.id}/activate`, `Активировать ${candidate.id} v${candidate.ruleVersion}? Действие ограничено ${contract.action.type} на 1 пункт и может быть откачено.`, `Кандидат ${candidate.id} активирован вручную.`)}
                                    className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 text-xs font-bold text-emerald-300 transition-colors hover:bg-emerald-500/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 disabled:cursor-not-allowed disabled:opacity-50">
                                    <GitBranch className="h-4 w-4" />{busy === key ? 'Активация…' : 'Активировать вручную'}
                                  </button>
                                )}
                                {candidate.lifecycleStatus === 'CANDIDATE' && !candidate.executable && <p className="text-[10px] text-amber-300">Активация недоступна: отсутствует валидный execution contract. Наблюдение сохранено.</p>}
                              </div>
                            );
                          })}
                        </div>

                        {agent.activations.some(activation => activation.status === 'APPLIED') && <div className="space-y-2">
                          <h5 className="text-[10px] font-bold uppercase tracking-widest text-zinc-500">Активации и откат</h5>
                          {agent.activations.filter(activation => activation.status === 'APPLIED').map(activation => {
                            const key = `activation:${activation.id}`;
                            return <div key={activation.id} className="flex flex-col gap-2 border-b border-zinc-800/40 pb-3 sm:flex-row sm:items-center sm:justify-between">
                              <span className="font-mono text-[10px] text-zinc-400">{activation.ruleId} v{activation.ruleVersion} · {activation.activatedBy} · {dateTime(activation.activatedAt)}</span>
                              <button type="button" disabled={busy !== null} onClick={() => void mutate(key, `/api/agent-governance/activations/${activation.id}/rollback`, `Откатить активацию ${activation.ruleId}? Прежние ACTIVE-версии будут восстановлены.`, `Активация ${activation.ruleId} откачена.`)}
                                className="inline-flex min-h-11 shrink-0 cursor-pointer items-center justify-center gap-2 rounded-lg border border-amber-500/30 px-3 text-xs font-bold text-amber-300 transition-colors hover:bg-amber-500/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:cursor-not-allowed disabled:opacity-50"><RotateCcw className="h-4 w-4" />{busy === key ? 'Откат…' : 'Откатить'}</button>
                            </div>;
                          })}
                        </div>}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          </div>

          <div className="space-y-3">
            <div className="flex items-center gap-2"><Archive className="h-4 w-4 text-zinc-500" /><h4 className="text-[10px] font-bold uppercase tracking-widest text-zinc-400">Предложения Архивариуса</h4></div>
            {snapshot.governance.proposals.length === 0 ? <p className="rounded-lg border border-dashed border-zinc-800 p-5 text-xs text-zinc-600">Предложений пока нет. Archivist и Retrospective не изменяют активную базу автоматически.</p> : <div className="divide-y divide-zinc-800/60 rounded-lg border border-zinc-800/60">
              {[...pending, ...reviewed].map(proposal => {
                const applyKey = `apply:${proposal.id}`;
                const rejectKey = `reject:${proposal.id}`;
                const rollbackKey = `rollback:${proposal.id}`;
                return <article key={proposal.id} className="space-y-3 p-4">
                  <div className="flex flex-col justify-between gap-2 sm:flex-row sm:items-start">
                    <div className="min-w-0"><div className="text-xs font-bold text-zinc-200">{proposalActionLabels[proposal.action]}</div><div className="mt-1 break-all font-mono text-[9px] text-zinc-500">{proposal.source} · {proposal.targetRuleId || proposal.candidateRule?.id || 'lifecycle'} · {dateTime(proposal.updatedAt)}</div></div>
                    <StatusBadge status={proposal.status} />
                  </div>
                  <p className="text-[11px] leading-relaxed text-zinc-400">{proposal.reason}</p>
                  {proposal.originalAction && <p className="text-[10px] text-amber-300">Исходное действие: {proposal.originalAction}. Автоматическое применение остановлено до появления достаточных доказательств.</p>}
                  <div className="font-mono text-[9px] text-zinc-500">N={proposal.evidence?.sampleSize ?? '—'} · coverage={number(proposal.evidence?.coveragePct, 0)}% · CI95 {interval(proposal.evidence?.expectancyCI95 || undefined)}</div>
                  <div className="flex flex-col gap-2 sm:flex-row">
                    {proposal.status === 'PENDING_MANUAL_REVIEW' && proposal.action !== 'INSUFFICIENT_DATA' && <button type="button" disabled={busy !== null} onClick={() => void mutate(applyKey, `/api/agent-governance/proposals/${proposal.id}/apply`, `Применить предложение ${proposal.id}? Изменение будет сохранено с snapshot для отката.`, `Предложение ${proposal.id} применено вручную.`)}
                      className="inline-flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-lg border border-cyan-500/30 bg-cyan-500/10 px-3 text-xs font-bold text-cyan-300 transition-colors hover:bg-cyan-500/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400 disabled:cursor-not-allowed disabled:opacity-50"><Check className="h-4 w-4" />{busy === applyKey ? 'Применение…' : proposal.action === 'KEEP' ? 'Подтвердить KEEP' : 'Применить'}</button>}
                    {proposal.status === 'PENDING_MANUAL_REVIEW' && <button type="button" disabled={busy !== null} onClick={() => void mutate(rejectKey, `/api/agent-governance/proposals/${proposal.id}/reject`, `Отклонить предложение ${proposal.id}? Активная база не изменится.`, `Предложение ${proposal.id} отклонено.`)}
                      className="inline-flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-lg border border-zinc-700 px-3 text-xs font-bold text-zinc-300 transition-colors hover:border-rose-500/40 hover:text-rose-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400 disabled:cursor-not-allowed disabled:opacity-50"><X className="h-4 w-4" />{busy === rejectKey ? 'Отклонение…' : 'Отклонить'}</button>}
                    {proposal.status === 'APPLIED' && proposal.action !== 'KEEP' && proposal.action !== 'INSUFFICIENT_DATA' && <button type="button" disabled={busy !== null} onClick={() => void mutate(rollbackKey, `/api/agent-governance/proposals/${proposal.id}/rollback`, `Откатить предложение ${proposal.id}? Будут восстановлены только затронутые правила.`, `Предложение ${proposal.id} откачено.`)}
                      className="inline-flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-lg border border-amber-500/30 px-3 text-xs font-bold text-amber-300 transition-colors hover:bg-amber-500/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:cursor-not-allowed disabled:opacity-50"><RotateCcw className="h-4 w-4" />{busy === rollbackKey ? 'Откат…' : 'Откатить'}</button>}
                  </div>
                </article>;
              })}
            </div>}
          </div>

          <div className="flex items-start gap-2 text-[10px] leading-relaxed text-zinc-600"><Info className="mt-0.5 h-3.5 w-3.5 shrink-0" /><p>Рекурсивное самосовершенствование ограничено доказательствами: система может накапливать и перепроверять гипотезы, но прибыльность, причинный вклад и экспоненциальный рост не предполагаются и не гарантируются.</p></div>
        </>
      )}
    </section>
  );
}
