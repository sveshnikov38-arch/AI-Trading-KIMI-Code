import React, { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Loader2, RefreshCw, ShieldCheck } from 'lucide-react';

interface ActualExecutionEvidence {
  orderId: string;
  fillCount: number;
  filledContracts: number;
  averageFillPrice: number;
  firstFillAt: number;
  lastFillAt: number;
  notionalUsd?: number;
  notionalStatus: 'CONFIRMED' | 'UNAVAILABLE';
  notionalReason?: string;
  feeUsd?: number;
  feeStatus: 'CONFIRMED' | 'UNAVAILABLE';
  feeReason?: string;
}

interface ReconciliationResult {
  status: string;
  canConfirm: boolean;
  reason: string;
  checkedAt: number;
  readOnly: boolean;
  ordersSubmitted: number;
  evidence?: {
    orderId?: string;
    orderStatus?: string;
    filledContracts?: number;
    averageFillPrice?: number;
    remainingContracts?: number;
    positionState?: string;
    entryExecution?: ActualExecutionEvidence;
    closeExecution?: ActualExecutionEvidence;
  };
}

interface Props {
  trade: {
    id: string;
    status: string;
    closeState?: string;
    closeNeedsReconciliation?: boolean;
    needsReconciliation?: boolean;
    exchangeOrderId?: string;
    closeOrderId?: string;
    closeAttemptId?: string;
  };
  onRecovered: (trade: any) => void;
}

const STATUS_LABELS: Record<string, string> = {
  CONFIRMED_OPEN: 'Вход подтверждён',
  CONFIRMED_NON_FILL: 'Ордер входа не исполнен',
  CONFIRMED_FULL_CLOSE: 'Полное закрытие подтверждено',
  CONFIRMED_PARTIAL_CLOSE: 'Подтверждено частичное закрытие',
  CONFIRMED_NOT_EXECUTED: 'Закрытие не было исполнено',
  NOT_FOUND: 'Ордер не найден',
  AMBIGUOUS: 'Данные противоречивы',
  UNKNOWN: 'Состояние остаётся неизвестным'
};

const REASON_LABELS: Record<string, string> = {
  ENTRY_FILL_AND_POSITION_CONFIRMED: 'OrderId, фактические fills и открытая позиция совпадают.',
  ENTRY_ORDER_CANCELLED_WITH_ZERO_FILL: 'Ордер завершён без исполнения, позиции нужной стороны нет.',
  CLOSE_FILL_AND_FLAT_POSITION_CONFIRMED: 'Closing fills подтверждены, остаток позиции равен нулю.',
  PARTIAL_FILL_AND_REMAINING_POSITION_CONFIRMED: 'Часть объёма исполнена, остаток позиции подтверждён.',
  FULL_CLOSE_LEFT_REMAINING_EXPOSURE: 'Ордер исполнен не полностью: сделка останется открытой на остаток.',
  CLOSE_ORDER_CANCELLED_WITH_ZERO_FILL: 'Ордер закрытия отменён без fills, позиция остаётся открытой.',
  MULTI_ACCOUNT_REVIEW_REQUIRED: 'Несколько активных аккаунтов требуют раздельной проверки; автоматическое восстановление запрещено.',
  MISSING_EXCHANGE_ORDER_ID: 'В записи сделки нет однозначного идентификатора биржевого ордера.',
  ORDER_OR_POSITION_READ_FAILED: 'WEEX не вернула полный набор данных. Это не доказывает отсутствие ордера или позиции.',
  ORDER_NOT_FOUND: 'Ордер не найден. Отсутствие записи не используется как доказательство отмены.',
  FILLS_READ_FAILED: 'Не удалось прочитать фактические fills. Состояние не изменено.',
  ORDER_AND_FILL_QUANTITY_MISMATCH: 'Объём ордера не совпадает с суммой фактических fills.',
  POSITION_SIDE_AMBIGUOUS: 'Биржа вернула неоднозначную сторону или несколько подходящих позиций.',
  ENTRY_FILLED_BUT_POSITION_NOT_MATCHED: 'Fill найден, но текущая позиция не подтверждает открытый вход нужной стороны.',
  PARTIAL_CLOSE_LEFT_FLAT_POSITION: 'После частичного ордера позиция отсутствует; это нельзя считать подтверждённым частичным закрытием.',
  ORDER_NOT_IN_FINAL_FILLED_STATE: 'Fills найдены, но ордер ещё не находится в финальном исполненном состоянии.',
  CLOSE_EXECUTION_NOT_PROVEN: 'Недостаточно доказательств исполнения закрытия.',
  ENTRY_EXECUTION_NOT_PROVEN: 'Недостаточно доказательств исполнения входа.'
};

async function readJson(response: Response): Promise<any> {
  const contentType = response.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) throw new Error('Сервер вернул не-JSON ответ. Состояние не изменено.');
  const data = await response.json();
  if (!response.ok) throw new Error(data?.error || `HTTP ${response.status}`);
  return data;
}

const FINANCIAL_REASON_LABELS: Record<string, string> = {
  MISSING_FILL_COST: 'Биржа не вернула notional хотя бы одного fill.',
  MALFORMED_FILL_COST: 'Notional fill отсутствует или имеет некорректный формат.',
  MISSING_FILL_FEE: 'Комиссия хотя бы одного fill не возвращена.',
  MISSING_OR_MALFORMED_FILL_FEES: 'Список комиссий fill пуст или повреждён.',
  MALFORMED_FILL_FEE: 'Комиссия fill имеет некорректный формат.',
  NON_USDT_FILL_FEE: 'Комиссия указана не в USDT; автоматический пересчёт запрещён.',
  MISSING_FILL_FEE_CURRENCY: 'Валюта комиссии fill не указана.'
};

function formatNotional(execution: ActualExecutionEvidence): string {
  return execution.notionalStatus === 'CONFIRMED' && typeof execution.notionalUsd === 'number' && Number.isFinite(execution.notionalUsd) && execution.notionalUsd > 0
    ? `${execution.notionalUsd.toFixed(2)} USDT`
    : 'Недоступно';
}

function formatFee(execution: ActualExecutionEvidence): string {
  return execution.feeStatus === 'CONFIRMED' && typeof execution.feeUsd === 'number' && Number.isFinite(execution.feeUsd) && execution.feeUsd >= 0
    ? `${Number(execution.feeUsd.toFixed(8))} USDT`
    : 'Недоступно';
}

function ExecutionFinancials({ label, execution }: { label: string; execution: ActualExecutionEvidence }) {
  const reason = execution.notionalReason || execution.feeReason;
  return (
    <div className="rounded-md border border-zinc-800 bg-zinc-900/40 p-2.5 min-w-0">
      <div className="text-[10px] font-bold text-zinc-400 mb-2">{label} · {execution.fillCount} fill</div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px] font-mono">
        <div><div className="text-zinc-600 font-sans text-[10px]">NOTIONAL</div><div className="text-zinc-200 break-words">{formatNotional(execution)}</div></div>
        <div><div className="text-zinc-600 font-sans text-[10px]">КОМИССИЯ USDT</div><div className="text-zinc-200 break-words">{formatFee(execution)}</div></div>
      </div>
      {reason && <div className="text-[10px] text-amber-300/90 mt-2 leading-relaxed">{FINANCIAL_REASON_LABELS[reason] || `Финансовые данные неполны: ${reason}.`}</div>}
    </div>
  );
}

export function TradeReconciliationPanel({ trade, onRecovered }: Props) {
  const [busy, setBusy] = useState<'check' | 'confirm' | null>(null);
  const [checkId, setCheckId] = useState('');
  const [result, setResult] = useState<ReconciliationResult | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    setCheckId('');
    setResult(null);
    setError('');
  }, [trade.id, trade.status, trade.closeState, trade.closeNeedsReconciliation, trade.needsReconciliation, trade.exchangeOrderId, trade.closeOrderId, trade.closeAttemptId]);

  const check = async () => {
    if (busy) return;
    setBusy('check');
    setError('');
    try {
      const response = await fetch('/api/real-trade/reconcile/check', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tradeId: trade.id })
      });
      const data = await readJson(response);
      if (!data.success || !data.reconciliation || typeof data.checkId !== 'string') {
        throw new Error('Некорректный результат сверки. Состояние не изменено.');
      }
      setCheckId(data.checkId);
      setResult(data.reconciliation);
    } catch (caught: any) {
      setResult(null);
      setCheckId('');
      setError(caught?.message || 'Не удалось проверить состояние');
    } finally {
      setBusy(null);
    }
  };

  const confirm = async () => {
    if (busy || !checkId || !result?.canConfirm) return;
    setBusy('confirm');
    setError('');
    try {
      const response = await fetch('/api/real-trade/reconcile/confirm', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tradeId: trade.id, checkId })
      });
      const data = await readJson(response);
      if (!data.success || !data.trade || data.trade.id !== trade.id) {
        throw new Error('Сервер не подтвердил восстановление сделки');
      }
      onRecovered(data.trade);
    } catch (caught: any) {
      setError(caught?.message || 'Восстановление не выполнено');
      setCheckId('');
      setResult(null);
    } finally {
      setBusy(null);
    }
  };

  const evidence = result?.evidence;
  const isConfirmable = Boolean(result?.canConfirm && checkId);
  const isCloseRecovery = result?.status === 'CONFIRMED_FULL_CLOSE' || result?.status === 'CONFIRMED_PARTIAL_CLOSE';
  const entryExecution = evidence?.entryExecution;
  const closeExecution = evidence?.closeExecution;
  const hasCompleteActualEvidence = (execution?: ActualExecutionEvidence) => Boolean(
    execution &&
    execution.notionalStatus === 'CONFIRMED' && typeof execution.notionalUsd === 'number' && Number.isFinite(execution.notionalUsd) && execution.notionalUsd > 0 &&
    execution.feeStatus === 'CONFIRMED' && typeof execution.feeUsd === 'number' && Number.isFinite(execution.feeUsd) && execution.feeUsd >= 0
  );
  const willUseActualNet = Boolean(
    isCloseRecovery && isConfirmable &&
    hasCompleteActualEvidence(entryExecution) && hasCompleteActualEvidence(closeExecution) &&
    entryExecution?.orderId === trade.exchangeOrderId && closeExecution?.orderId === evidence?.orderId &&
    closeExecution!.filledContracts <= entryExecution!.filledContracts * 1.000001
  );

  return (
    <section className="border-b border-amber-500/20 bg-amber-500/[0.06] p-3 sm:p-4" aria-label="Сверка неизвестного состояния сделки">
      <div className="flex flex-col xl:flex-row xl:items-start xl:justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0">
          <div className="p-2 rounded-lg bg-amber-500/10 border border-amber-500/20 shrink-0">
            <AlertTriangle className="w-4 h-4 text-amber-400" />
          </div>
          <div className="min-w-0">
            <div className="text-[11px] font-black text-amber-300 uppercase tracking-wider">Требуется сверка с WEEX</div>
            <p className="text-[11px] leading-relaxed text-zinc-400 mt-1 max-w-3xl">
              Исход ордера не подтверждён. Автоматический повтор запрещён. Проверка только читает ордер, фактические fills и позицию; статус изменится лишь после отдельного подтверждения.
            </p>
          </div>
        </div>
        <div className="flex flex-wrap gap-2 shrink-0">
          <button
            type="button"
            onClick={check}
            disabled={busy !== null}
            className="min-h-10 px-3 py-2 rounded-lg border border-amber-500/30 bg-amber-500/10 hover:bg-amber-500/15 disabled:opacity-50 text-amber-200 text-[10px] font-black uppercase tracking-wider transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 flex items-center justify-center gap-2"
          >
            {busy === 'check' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
            {result ? 'Проверить снова' : 'Проверить состояние'}
          </button>
          {isConfirmable && (
            <button
              type="button"
              onClick={confirm}
              disabled={busy !== null}
              className="min-h-10 px-3 py-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 hover:bg-emerald-500/15 disabled:opacity-50 text-emerald-300 text-[10px] font-black uppercase tracking-wider transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 flex items-center justify-center gap-2"
            >
              {busy === 'confirm' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ShieldCheck className="w-3.5 h-3.5" />}
              Подтвердить восстановление
            </button>
          )}
        </div>
      </div>

      <div aria-live="polite">
        {result && (
          <div className="mt-3 rounded-lg border border-zinc-800 bg-zinc-950/70 p-3">
            <div className="flex items-start gap-2">
              {result.canConfirm
                ? <CheckCircle2 className="w-4 h-4 text-emerald-400 mt-0.5 shrink-0" />
                : <AlertTriangle className="w-4 h-4 text-amber-400 mt-0.5 shrink-0" />}
              <div>
                <div className={result.canConfirm ? 'text-xs font-bold text-emerald-300' : 'text-xs font-bold text-amber-300'}>
                  {STATUS_LABELS[result.status] || 'Состояние не подтверждено'}
                </div>
                <div className="text-[11px] text-zinc-400 mt-1 leading-relaxed">
                  {REASON_LABELS[result.reason] || `Причина: ${result.reason}. Восстановление доступно только при однозначных доказательствах.`}
                </div>
              </div>
            </div>
            {evidence && (
              <div className="grid grid-cols-2 md:grid-cols-5 gap-2 mt-3 text-[10px] font-mono">
                <div className="min-w-0"><div className="text-zinc-600 font-sans">ORDER</div><div className="text-zinc-300 truncate" title={evidence.orderId}>{evidence.orderId || '—'}</div></div>
                <div><div className="text-zinc-600 font-sans">СТАТУС</div><div className="text-zinc-300">{evidence.orderStatus || '—'}</div></div>
                <div><div className="text-zinc-600 font-sans">FILLS</div><div className="text-zinc-300">{evidence.filledContracts ?? '—'}</div></div>
                <div><div className="text-zinc-600 font-sans">ЦЕНА FILL</div><div className="text-zinc-300">{evidence.averageFillPrice ?? '—'}</div></div>
                <div><div className="text-zinc-600 font-sans">ОСТАТОК</div><div className="text-zinc-300">{evidence.remainingContracts ?? (evidence.positionState === 'flat' ? '0' : '—')}</div></div>
              </div>
            )}
            {(entryExecution || closeExecution) && (
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-2 mt-3">
                {entryExecution && <ExecutionFinancials label="ВХОД" execution={entryExecution} />}
                {closeExecution && <ExecutionFinancials label="ВЫХОД" execution={closeExecution} />}
              </div>
            )}
            {isCloseRecovery && isConfirmable && (
              <div className={willUseActualNet
                ? 'mt-3 text-[11px] leading-relaxed text-emerald-300 border border-emerald-500/20 bg-emerald-500/[0.06] rounded-md p-2.5'
                : 'mt-3 text-[11px] leading-relaxed text-amber-300 border border-amber-500/20 bg-amber-500/[0.06] rounded-md p-2.5'}
              >
                <strong>{willUseActualNet ? 'ФАКТ. NET после восстановления. ' : 'ОЦЕНКА NET после восстановления. '}</strong>
                {willUseActualNet
                  ? 'Notional и USDT-комиссии входа/выхода полны и связаны с ордерами сделки; расчётное проскальзывание повторно не вычитается.'
                  : 'Полных финансовых доказательств нет. Сервер сохранит явно маркированную оценку; отсутствующая комиссия не будет считаться нулевой.'}
              </div>
            )}
            {isConfirmable && <div className="text-[10px] text-zinc-500 mt-3">Перед записью сервер повторно запросит WEEX и проверит, что сделка не изменилась после этой сверки.</div>}
          </div>
        )}
        {error && <div className="mt-3 text-[11px] leading-relaxed text-rose-300 break-words">{error}</div>}
      </div>
    </section>
  );
}
