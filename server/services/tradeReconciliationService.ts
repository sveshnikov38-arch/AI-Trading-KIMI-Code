import crypto from 'crypto';
import {
  getAllConfiguredExchangeAccounts,
  inspectExchangePositionsForSide,
  normalizeOrderId,
  normalizeTradePositionSide
} from './realTradeEngine.ts';
import { normalizeSymbolKey } from './realRiskGuard.ts';
import {
  aggregateRealTradeClosePnl,
  buildActualExecutionEvidence,
  createActualOrEstimatedCloseEventPnl,
  sanitizeActualExecutionEvidence,
  type ActualExecutionEvidence
} from './actualFillSettlement.ts';
import type { CostModel } from './costModel.ts';

export type ReconciliationKind = 'ENTRY' | 'CLOSE';
export type ReconciliationStatus =
  | 'CONFIRMED_OPEN'
  | 'CONFIRMED_NON_FILL'
  | 'CONFIRMED_FULL_CLOSE'
  | 'CONFIRMED_PARTIAL_CLOSE'
  | 'CONFIRMED_NOT_EXECUTED'
  | 'NOT_FOUND'
  | 'AMBIGUOUS'
  | 'UNKNOWN';

export interface ReconciliationEvidence {
  accountId?: string;
  orderId?: string;
  orderStatus?: string;
  orderFilledContracts?: number;
  fillCount?: number;
  filledContracts?: number;
  averageFillPrice?: number;
  firstFillAt?: number;
  lastFillAt?: number;
  positionState?: 'matched' | 'flat' | 'opposite_only' | 'ambiguous_or_unknown_side';
  remainingContracts?: number;
  entryExecution?: ActualExecutionEvidence;
  closeExecution?: ActualExecutionEvidence;
}

export interface TradeReconciliationResult {
  tradeId: string;
  kind: ReconciliationKind;
  status: ReconciliationStatus;
  canConfirm: boolean;
  reason: string;
  checkedAt: number;
  readOnly: true;
  ordersSubmitted: 0;
  evidence: ReconciliationEvidence;
  evidenceFingerprint: string;
}

export interface TradeReconciliationContext {
  getGlobalSettings: () => any;
  getReadOnlyCcxtClient?: (config: any) => any;
  formatFuturesSymbol?: (symbol: string, exchange?: string) => string;
  getFinalizedCloseResults?: (closeAttemptId: string, symbol: string, side: 'LONG' | 'SHORT') => Array<{ orderId?: string }>;
  now?: () => number;
}

interface NormalizedFill {
  orderId: string;
  price: number;
  contracts: number;
  timestamp: number;
  cost?: unknown;
  fee?: unknown;
  fees?: unknown;
}

const CONFIRMABLE = new Set<ReconciliationStatus>([
  'CONFIRMED_OPEN',
  'CONFIRMED_NON_FILL',
  'CONFIRMED_FULL_CLOSE',
  'CONFIRMED_PARTIAL_CLOSE',
  'CONFIRMED_NOT_EXECUTED'
]);
const CANCELLED_ORDER_STATES = new Set(['canceled', 'cancelled', 'rejected', 'expired']);
const FILLED_ORDER_STATES = new Set(['closed', 'filled']);
const FILL_TIME_TOLERANCE_MS = 5 * 60 * 1000;

function stableSerialize(value: any): string {
  if (Array.isArray(value)) return `[${value.map(stableSerialize).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableSerialize(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function fingerprint(value: any): string {
  return crypto.createHash('sha256').update(stableSerialize(value)).digest('hex');
}

export function getTradeReconciliationFingerprint(trade: any): string {
  return fingerprint({
    id: trade?.id,
    status: trade?.status,
    symbol: trade?.symbol,
    side: trade?.side,
    amount: trade?.amount,
    margin: trade?.margin,
    entryPrice: trade?.entryPrice,
    leverage: trade?.leverage,
    openTime: trade?.openTime,
    exchangeOrderId: trade?.exchangeOrderId,
    entryIntentId: trade?.entryIntentId,
    intentTimestamp: trade?.intentTimestamp,
    reconciliationMetadata: trade?.reconciliationMetadata,
    accountOutcomes: trade?.accountOutcomes,
    needsReconciliation: trade?.needsReconciliation,
    closeAttemptId: trade?.closeAttemptId,
    closeOrderId: trade?.closeOrderId,
    closeKind: trade?.closeKind,
    closeRequestedAt: trade?.closeRequestedAt,
    closeStageIndex: trade?.closeStageIndex,
    closeState: trade?.closeState,
    closeNeedsReconciliation: trade?.closeNeedsReconciliation,
    stopLoss: trade?.stopLoss,
    takeProfit: trade?.takeProfit,
    tpStages: trade?.tpStages,
    history: trade?.history
  });
}

function result(
  trade: any,
  kind: ReconciliationKind,
  status: ReconciliationStatus,
  reason: string,
  checkedAt: number,
  evidence: ReconciliationEvidence = {}
): TradeReconciliationResult {
  return {
    tradeId: String(trade?.id || ''),
    kind,
    status,
    canConfirm: CONFIRMABLE.has(status),
    reason,
    checkedAt,
    readOnly: true,
    ordersSubmitted: 0,
    evidence,
    evidenceFingerprint: fingerprint({ kind, status, reason, evidence })
  };
}

function getReconciliationKind(trade: any): ReconciliationKind | undefined {
  const status = String(trade?.status || '').toUpperCase();
  if (status === 'PENDING_OPEN' || status === 'OPEN_UNKNOWN') return 'ENTRY';
  if (
    status === 'OPEN' &&
    (trade?.closeNeedsReconciliation === true || trade?.closeState === 'OPEN_UNKNOWN' || trade?.closeState === 'PENDING')
  ) return 'CLOSE';
  return undefined;
}

function getOrderId(trade: any, kind: ReconciliationKind): string | undefined {
  if (kind === 'ENTRY') {
    const outcomeOrderId = Array.isArray(trade?.accountOutcomes) && trade.accountOutcomes.length === 1
      ? normalizeOrderId(trade.accountOutcomes[0]?.orderId)
      : undefined;
    return normalizeOrderId(trade?.exchangeOrderId) ||
      normalizeOrderId(trade?.reconciliationMetadata?.orderId) ||
      outcomeOrderId;
  }
  return normalizeOrderId(trade?.closeOrderId) ||
    normalizeOrderId(trade?.reconciliationMetadata?.closeOrderId);
}

function numeric(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function positive(value: unknown): number | undefined {
  const parsed = numeric(value);
  return parsed !== undefined && parsed > 0 ? parsed : undefined;
}

function normalizeSide(value: unknown): 'LONG' | 'SHORT' | undefined {
  return normalizeTradePositionSide(value);
}

function normalizeOrderSide(value: unknown): 'buy' | 'sell' | undefined {
  const side = String(value || '').trim().toLowerCase();
  return side === 'buy' || side === 'sell' ? side : undefined;
}

function normalizeTimestamp(value: unknown): number | undefined {
  const parsed = numeric(value);
  return parsed !== undefined && parsed > 0 ? parsed : undefined;
}

function getPositionContracts(position: any): number | undefined {
  return positive(position?.contracts) ??
    positive(position?.info?.contracts) ??
    positive(position?.info?.size) ??
    positive(position?.info?.total);
}

function quantitiesMatch(left: number, right: number): boolean {
  const tolerance = Math.max(1e-8, Math.max(Math.abs(left), Math.abs(right)) * 1e-6);
  return Math.abs(left - right) <= tolerance;
}

function expectedOrderSide(side: 'LONG' | 'SHORT', kind: ReconciliationKind): 'buy' | 'sell' {
  if (kind === 'ENTRY') return side === 'LONG' ? 'buy' : 'sell';
  return side === 'LONG' ? 'sell' : 'buy';
}

function validateOrderIdentity(
  order: any,
  orderId: string,
  symbol: string,
  side: 'LONG' | 'SHORT',
  kind: ReconciliationKind
): string | undefined {
  if (!order || typeof order !== 'object') return 'ORDER_NOT_RETURNED';
  if (normalizeOrderId(order.id ?? order.orderId) !== orderId) return 'ORDER_ID_MISMATCH';
  if (!order.symbol || normalizeSymbolKey(order.symbol) !== normalizeSymbolKey(symbol)) return 'ORDER_SYMBOL_MISMATCH';
  if (normalizeOrderSide(order.side) !== expectedOrderSide(side, kind)) return 'ORDER_SIDE_MISMATCH';
  const positionSide = normalizeSide(order.positionSide ?? order.info?.positionSide ?? order.info?.holdSide);
  if (positionSide && positionSide !== side) return 'ORDER_POSITION_SIDE_MISMATCH';
  return undefined;
}

function collectFills(
  fills: any[],
  orderId: string,
  symbol: string,
  side: 'LONG' | 'SHORT',
  kind: ReconciliationKind,
  since: number,
  now: number
): { fills?: NormalizedFill[]; reason?: string } {
  const matched = fills.filter(fill => normalizeOrderId(fill?.orderId ?? fill?.order) === orderId);
  if (matched.length === 0) return { fills: [] };
  const normalized: NormalizedFill[] = [];
  for (const fill of matched) {
    if (!fill?.symbol || normalizeSymbolKey(fill.symbol) !== normalizeSymbolKey(symbol)) {
      return { reason: 'FILL_SYMBOL_MISMATCH' };
    }
    if (normalizeOrderSide(fill.side) !== expectedOrderSide(side, kind)) return { reason: 'FILL_SIDE_MISMATCH' };
    const positionSide = normalizeSide(fill.positionSide ?? fill.info?.positionSide ?? fill.info?.holdSide);
    if (positionSide && positionSide !== side) return { reason: 'FILL_POSITION_SIDE_MISMATCH' };
    const price = positive(fill.price);
    const contracts = positive(fill.amount ?? fill.contracts);
    const timestamp = normalizeTimestamp(fill.timestamp);
    if (price === undefined || contracts === undefined || timestamp === undefined) return { reason: 'MALFORMED_FILL' };
    if (timestamp < since - FILL_TIME_TOLERANCE_MS || timestamp > now + FILL_TIME_TOLERANCE_MS) {
      return { reason: 'FILL_OUTSIDE_INTENT_WINDOW' };
    }
    normalized.push({
      orderId,
      price,
      contracts,
      timestamp,
      cost: fill.cost,
      fee: fill.fee,
      fees: fill.fees
    });
  }
  normalized.sort((a, b) => a.timestamp - b.timestamp);
  return { fills: normalized };
}

/**
 * Financial evidence recovery is deliberately best-effort. It may add sanitized entry
 * notional/fees to a confirmed close, but can never change the close lifecycle result.
 */
async function addEntryExecutionEvidenceForClose(args: {
  trade: any;
  client: any;
  formattedSymbol: string;
  side: 'LONG' | 'SHORT';
  now: number;
  evidence: ReconciliationEvidence;
}): Promise<ReconciliationEvidence> {
  const { trade, client, formattedSymbol, side, now, evidence } = args;
  const entryOrderId = normalizeOrderId(trade.exchangeOrderId);
  if (!entryOrderId) return evidence;

  const persisted = sanitizeActualExecutionEvidence(trade.entryExecution);
  if (persisted?.orderId === entryOrderId) {
    return { ...evidence, entryExecution: persisted };
  }

  try {
    const entryOrder = await client.fetchOrder(entryOrderId, formattedSymbol);
    if (validateOrderIdentity(entryOrder, entryOrderId, formattedSymbol, side, 'ENTRY')) return evidence;
    const entryOrderStatus = String(entryOrder?.status || '').trim().toLowerCase();
    const entryOrderFilledContracts = numeric(entryOrder?.filled);
    if (
      !FILLED_ORDER_STATES.has(entryOrderStatus) ||
      entryOrderFilledContracts === undefined ||
      entryOrderFilledContracts <= 0
    ) return evidence;

    const entryIntentTime = normalizeTimestamp(
      trade.intentTimestamp ?? trade.reconciliationMetadata?.intentTimestamp ?? trade.openTime
    ) ?? now;
    const rawEntryFills = await client.fetchMyTrades(
      formattedSymbol,
      Math.max(0, entryIntentTime - FILL_TIME_TOLERANCE_MS),
      200
    );
    if (!Array.isArray(rawEntryFills)) return evidence;
    const collected = collectFills(
      rawEntryFills,
      entryOrderId,
      formattedSymbol,
      side,
      'ENTRY',
      entryIntentTime,
      now
    );
    if (collected.reason || !collected.fills?.length) return evidence;
    const entryFilledContracts = collected.fills.reduce((sum, fill) => sum + fill.contracts, 0);
    if (!quantitiesMatch(entryOrderFilledContracts, entryFilledContracts)) return evidence;

    const entryExecution = buildActualExecutionEvidence(
      collected.fills,
      entryOrderId,
      entryOrderFilledContracts
    );
    return entryExecution?.orderId === entryOrderId
      ? { ...evidence, entryExecution }
      : evidence;
  } catch {
    return evidence;
  }
}

export async function inspectTradeForReconciliation(
  trade: any,
  ctx: TradeReconciliationContext
): Promise<TradeReconciliationResult> {
  const now = ctx.now?.() ?? Date.now();
  const kind = getReconciliationKind(trade);
  if (!trade?.isReal || !trade?.id || !kind) {
    return result(trade, 'ENTRY', 'UNKNOWN', 'TRADE_IS_NOT_RECONCILABLE', now);
  }
  const side = normalizeSide(trade.side);
  if (!side || !trade.symbol) return result(trade, kind, 'UNKNOWN', 'INVALID_TRADE_SYMBOL_OR_SIDE', now);
  if (kind === 'ENTRY' && (!(positive(trade.amount) !== undefined) || !(positive(trade.leverage) !== undefined))) {
    return result(trade, kind, 'AMBIGUOUS', 'INVALID_ENTRY_FINANCIAL_FIELDS', now);
  }
  if (kind === 'CLOSE' && (!(positive(trade.entryPrice) !== undefined) || !(positive(trade.amount) !== undefined) || !(positive(trade.leverage) !== undefined))) {
    return result(trade, kind, 'AMBIGUOUS', 'INVALID_CLOSE_FINANCIAL_FIELDS', now);
  }

  let orderId = getOrderId(trade, kind);
  if (!orderId && kind === 'CLOSE' && trade.closeAttemptId && ctx.getFinalizedCloseResults) {
    const journalResults = ctx.getFinalizedCloseResults(String(trade.closeAttemptId), String(trade.symbol), side);
    const journalOrderIds = [...new Set(journalResults.map(item => normalizeOrderId(item?.orderId)).filter((id): id is string => Boolean(id)))];
    if (journalOrderIds.length > 1) {
      return result(trade, kind, 'AMBIGUOUS', 'CLOSE_JOURNAL_ORDER_CONFLICT', now, {});
    }
    orderId = journalOrderIds[0];
  }
  if (!orderId) return result(trade, kind, 'UNKNOWN', 'MISSING_EXCHANGE_ORDER_ID', now, {});

  const accounts = getAllConfiguredExchangeAccounts(ctx.getGlobalSettings());
  if (accounts.length === 0) return result(trade, kind, 'UNKNOWN', 'NO_ENABLED_EXCHANGE_ACCOUNT', now, { orderId });
  if (accounts.length !== 1) {
    return result(trade, kind, 'AMBIGUOUS', 'MULTI_ACCOUNT_REVIEW_REQUIRED', now, { orderId });
  }
  if (!ctx.getReadOnlyCcxtClient) {
    return result(trade, kind, 'UNKNOWN', 'READ_ONLY_CLIENT_UNAVAILABLE', now, { orderId, accountId: accounts[0].id });
  }

  const client = ctx.getReadOnlyCcxtClient(accounts[0]);
  if (!client || typeof client.fetchOrder !== 'function' || typeof client.fetchMyTrades !== 'function' || typeof client.fetchPositions !== 'function') {
    return result(trade, kind, 'UNKNOWN', 'READ_ONLY_METHODS_UNAVAILABLE', now, { orderId, accountId: accounts[0].id });
  }
  const formattedSymbol = ctx.formatFuturesSymbol?.(trade.symbol, accounts[0].exchange) || trade.symbol;
  const baseEvidence: ReconciliationEvidence = { orderId, accountId: accounts[0].id };

  let order: any;
  let positions: any[];
  let rawFills: any[];
  try {
    [order, positions] = await Promise.all([
      client.fetchOrder(orderId, formattedSymbol),
      client.fetchPositions([formattedSymbol])
    ]);
  } catch (error: any) {
    const notFound = error?.name === 'OrderNotFound' || error?.constructor?.name === 'OrderNotFound';
    return result(
      trade,
      kind,
      notFound ? 'NOT_FOUND' : 'UNKNOWN',
      notFound ? 'ORDER_NOT_FOUND' : 'ORDER_OR_POSITION_READ_FAILED',
      now,
      baseEvidence
    );
  }
  if (!Array.isArray(positions)) return result(trade, kind, 'UNKNOWN', 'POSITION_READ_MALFORMED', now, baseEvidence);

  const identityError = validateOrderIdentity(order, orderId, formattedSymbol, side, kind);
  const orderStatus = String(order?.status || '').trim().toLowerCase() || undefined;
  const orderFilledContracts = numeric(order?.filled);
  const orderEvidence: ReconciliationEvidence = { ...baseEvidence, orderStatus, orderFilledContracts };
  if (identityError) return result(trade, kind, 'AMBIGUOUS', identityError, now, orderEvidence);

  const inspection = inspectExchangePositionsForSide(positions, trade.symbol, formattedSymbol, side);
  const remainingContracts = inspection.status === 'matched' ? getPositionContracts(inspection.position) : undefined;
  const evidenceWithPosition: ReconciliationEvidence = {
    ...orderEvidence,
    positionState: inspection.status,
    ...(remainingContracts !== undefined ? { remainingContracts } : {})
  };
  if (inspection.status === 'ambiguous_or_unknown_side') {
    return result(trade, kind, 'AMBIGUOUS', 'POSITION_SIDE_AMBIGUOUS', now, evidenceWithPosition);
  }
  if (inspection.status === 'matched' && remainingContracts === undefined) {
    return result(trade, kind, 'UNKNOWN', 'POSITION_SIZE_UNKNOWN', now, evidenceWithPosition);
  }

  const intentTime = normalizeTimestamp(kind === 'ENTRY'
    ? trade.intentTimestamp ?? trade.reconciliationMetadata?.intentTimestamp ?? trade.openTime
    : trade.closeRequestedAt) ?? now;
  try {
    rawFills = await client.fetchMyTrades(formattedSymbol, Math.max(0, intentTime - FILL_TIME_TOLERANCE_MS), 200);
  } catch {
    return result(trade, kind, 'UNKNOWN', 'FILLS_READ_FAILED', now, evidenceWithPosition);
  }
  if (!Array.isArray(rawFills)) return result(trade, kind, 'UNKNOWN', 'FILLS_READ_MALFORMED', now, evidenceWithPosition);

  const collected = collectFills(rawFills, orderId, formattedSymbol, side, kind, intentTime, now);
  if (collected.reason) return result(trade, kind, 'AMBIGUOUS', collected.reason, now, evidenceWithPosition);
  const fills = collected.fills || [];
  const filledContracts = fills.reduce((sum, fill) => sum + fill.contracts, 0);
  const notional = fills.reduce((sum, fill) => sum + fill.price * fill.contracts, 0);
  const averageFillPrice = filledContracts > 0 ? notional / filledContracts : undefined;
  const firstFillAt = fills[0]?.timestamp;
  const lastFillAt = fills[fills.length - 1]?.timestamp;
  let evidence: ReconciliationEvidence = {
    ...evidenceWithPosition,
    fillCount: fills.length,
    filledContracts,
    ...(averageFillPrice !== undefined ? { averageFillPrice } : {}),
    ...(firstFillAt !== undefined ? { firstFillAt } : {}),
    ...(lastFillAt !== undefined ? { lastFillAt } : {})
  };

  if (orderFilledContracts === undefined || orderFilledContracts < 0) {
    return result(trade, kind, 'UNKNOWN', 'ORDER_FILLED_SIZE_UNKNOWN', now, evidence);
  }
  if (!quantitiesMatch(orderFilledContracts, filledContracts)) {
    return result(trade, kind, 'AMBIGUOUS', 'ORDER_AND_FILL_QUANTITY_MISMATCH', now, evidence);
  }
  if (FILLED_ORDER_STATES.has(orderStatus || '') && filledContracts <= 0) {
    return result(trade, kind, 'AMBIGUOUS', 'FILLED_ORDER_WITHOUT_FILLS', now, evidence);
  }
  if (filledContracts > 0 && !FILLED_ORDER_STATES.has(orderStatus || '')) {
    return result(trade, kind, 'UNKNOWN', 'ORDER_NOT_IN_FINAL_FILLED_STATE', now, evidence);
  }

  if (fills.length > 0) {
    const execution = buildActualExecutionEvidence(fills, orderId, orderFilledContracts);
    if (execution) {
      evidence = {
        ...evidence,
        ...(kind === 'ENTRY' ? { entryExecution: execution } : { closeExecution: execution })
      };
    }
  }

  if (kind === 'ENTRY') {
    if (CANCELLED_ORDER_STATES.has(orderStatus || '') && filledContracts === 0) {
      if (inspection.status === 'flat' || inspection.status === 'opposite_only') {
        return result(trade, kind, 'CONFIRMED_NON_FILL', 'ENTRY_ORDER_CANCELLED_WITH_ZERO_FILL', now, evidence);
      }
      return result(trade, kind, 'AMBIGUOUS', 'ZERO_FILL_ORDER_WITH_MATCHING_POSITION', now, evidence);
    }
    if (filledContracts > 0 && averageFillPrice !== undefined) {
      if (inspection.status === 'matched') {
        return result(trade, kind, 'CONFIRMED_OPEN', 'ENTRY_FILL_AND_POSITION_CONFIRMED', now, evidence);
      }
      return result(trade, kind, 'AMBIGUOUS', 'ENTRY_FILLED_BUT_POSITION_NOT_MATCHED', now, evidence);
    }
    if (CANCELLED_ORDER_STATES.has(orderStatus || '')) {
      return result(trade, kind, 'AMBIGUOUS', 'CANCELLED_ORDER_WITH_UNRESOLVED_FILL', now, evidence);
    }
    return result(trade, kind, 'UNKNOWN', 'ENTRY_EXECUTION_NOT_PROVEN', now, evidence);
  }

  const closeKind = String(trade.closeKind || 'FULL').toUpperCase();
  const requestedContracts = positive(trade.requestedContracts);
  if (requestedContracts !== undefined && filledContracts > 0 && filledContracts - requestedContracts > Math.max(1e-8, requestedContracts * 1e-6)) {
    return result(trade, kind, 'AMBIGUOUS', 'FILL_EXCEEDS_REQUESTED_CLOSE_SIZE', now, evidence);
  }
  if (CANCELLED_ORDER_STATES.has(orderStatus || '') && filledContracts === 0) {
    if (inspection.status === 'matched') {
      return result(trade, kind, 'CONFIRMED_NOT_EXECUTED', 'CLOSE_ORDER_CANCELLED_WITH_ZERO_FILL', now, evidence);
    }
    return result(trade, kind, 'AMBIGUOUS', 'ZERO_FILL_CLOSE_WITH_FLAT_POSITION', now, evidence);
  }
  if (filledContracts > 0 && averageFillPrice !== undefined) {
    if (inspection.status === 'flat' || inspection.status === 'opposite_only') {
      if (closeKind === 'FULL') {
        const closeEvidence = await addEntryExecutionEvidenceForClose({
          trade,
          client,
          formattedSymbol,
          side,
          now,
          evidence
        });
        return result(trade, kind, 'CONFIRMED_FULL_CLOSE', 'CLOSE_FILL_AND_FLAT_POSITION_CONFIRMED', now, closeEvidence);
      }
      return result(trade, kind, 'AMBIGUOUS', 'PARTIAL_CLOSE_LEFT_FLAT_POSITION', now, evidence);
    }
    if (inspection.status === 'matched' && remainingContracts !== undefined) {
      const closeEvidence = await addEntryExecutionEvidenceForClose({
        trade,
        client,
        formattedSymbol,
        side,
        now,
        evidence
      });
      return result(
        trade,
        kind,
        'CONFIRMED_PARTIAL_CLOSE',
        closeKind === 'FULL' ? 'FULL_CLOSE_LEFT_REMAINING_EXPOSURE' : 'PARTIAL_FILL_AND_REMAINING_POSITION_CONFIRMED',
        now,
        closeEvidence
      );
    }
  }
  return result(trade, kind, 'UNKNOWN', 'CLOSE_EXECUTION_NOT_PROVEN', now, evidence);
}

export interface ApplyReconciliationContext {
  now?: number;
  costModel: CostModel;
  getUnifiedTradeClosePnl: (
    side: string,
    entryPrice: number,
    closePrice: number,
    amount: number,
    leverage: number,
    costModel?: any
  ) => {
    pnlUsd: number;
    pnlPercent?: number;
    grossPnlUsd?: number;
    feeUsd?: number;
    slippageUsd?: number;
  };
}

function recomputeRealTradeNetPnl(trade: any, ctx: ApplyReconciliationContext): void {
  aggregateRealTradeClosePnl(trade, event => ctx.getUnifiedTradeClosePnl(
    trade.side,
    trade.entryPrice,
    event.price,
    event.amount,
    trade.leverage,
    ctx.costModel
  ));
}

export function applyConfirmedReconciliation(
  sourceTrade: any,
  reconciliation: TradeReconciliationResult,
  ctx: ApplyReconciliationContext
): any {
  if (!reconciliation.canConfirm || !CONFIRMABLE.has(reconciliation.status)) {
    throw new Error('RECONCILIATION_NOT_CONFIRMABLE');
  }
  const trade = JSON.parse(JSON.stringify(sourceTrade));
  const now = ctx.now ?? Date.now();
  const evidence = reconciliation.evidence;
  const orderId = normalizeOrderId(evidence.orderId);
  if (!orderId) throw new Error('RECONCILIATION_ORDER_ID_MISSING');
  trade.reconciliationMetadata = {
    ...(trade.reconciliationMetadata || {}),
    needsReconciliation: false,
    reason: reconciliation.status,
    orderId,
    lastCheckedAt: reconciliation.checkedAt,
    confirmedAt: now,
    evidenceFingerprint: reconciliation.evidenceFingerprint
  };
  trade.reconciliationResolvedAt = now;

  if (reconciliation.status === 'CONFIRMED_OPEN') {
    const entryPrice = positive(evidence.averageFillPrice);
    const openTime = normalizeTimestamp(evidence.firstFillAt);
    if (entryPrice === undefined || openTime === undefined) throw new Error('CONFIRMED_OPEN_EVIDENCE_INVALID');
    trade.status = 'OPEN';
    trade.needsReconciliation = false;
    trade.exchangeOrderId = orderId;
    trade.entryPrice = entryPrice;
    trade.openTime = openTime;
    const entryExecution = sanitizeActualExecutionEvidence(evidence.entryExecution);
    if (entryExecution?.orderId === orderId) trade.entryExecution = entryExecution;
    else delete trade.entryExecution;
    delete trade.closeReason;
    delete trade.closeError;
    if (Array.isArray(trade.accountOutcomes)) {
      trade.accountOutcomes = trade.accountOutcomes.map((outcome: any) => ({
        ...outcome,
        success: true,
        needsReconciliation: false,
        orderId,
        entryPrice
      }));
    }
    trade.history = [...(trade.history || []), {
      time: openTime,
      type: 'OPEN',
      price: entryPrice,
      amount: trade.amount,
      reconciled: true
    }];
    return trade;
  }

  if (reconciliation.status === 'CONFIRMED_NON_FILL') {
    trade.status = 'CANCELLED';
    trade.needsReconciliation = false;
    trade.cancelledAt = now;
    trade.closeReason = 'ENTRY_NON_FILL_CONFIRMED_BY_WEEX';
    if (Array.isArray(trade.accountOutcomes)) {
      trade.accountOutcomes = trade.accountOutcomes.map((outcome: any) => ({
        ...outcome,
        success: false,
        needsReconciliation: false,
        orderId,
        reason: 'CONFIRMED_NON_FILL'
      }));
    }
    trade.history = [...(trade.history || []), {
      time: now,
      type: 'CANCELLED',
      price: 0,
      amount: trade.amount,
      reconciled: true
    }];
    return trade;
  }

  if (reconciliation.status === 'CONFIRMED_NOT_EXECUTED') {
    trade.status = 'OPEN';
    trade.closeState = 'NOT_EXECUTED';
    trade.closeReason = 'RECONCILED_CONFIRMED_NOT_EXECUTED';
    delete trade.closePrice;
    delete trade.closePriceSource;
    delete trade.closeConfirmedAt;
    delete trade.filledContracts;
    delete trade.remainingContracts;
    return trade;
  }

  const closePrice = positive(evidence.averageFillPrice);
  const filledContracts = positive(evidence.filledContracts);
  const closeTime = normalizeTimestamp(evidence.lastFillAt);
  if (closePrice === undefined || filledContracts === undefined || closeTime === undefined) {
    throw new Error('CONFIRMED_CLOSE_EVIDENCE_INVALID');
  }
  trade.closeOrderId = orderId;
  trade.closePrice = closePrice;
  trade.closePriceSource = 'ACTUAL_FILL';
  trade.closeConfirmedAt = now;
  trade.closeNeedsReconciliation = false;
  trade.needsReconciliation = false;
  trade.filledContracts = filledContracts;
  trade.remainingContracts = reconciliation.status === 'CONFIRMED_FULL_CLOSE' ? 0 : positive(evidence.remainingContracts);
  if (reconciliation.status !== 'CONFIRMED_FULL_CLOSE' && trade.remainingContracts === undefined) {
    throw new Error('CONFIRMED_PARTIAL_REMAINING_SIZE_INVALID');
  }
  const closeExecution = sanitizeActualExecutionEvidence(evidence.closeExecution);
  const confirmedCloseExecution = closeExecution?.orderId === orderId ? closeExecution : undefined;
  if (confirmedCloseExecution) trade.closeExecution = confirmedCloseExecution;
  else delete trade.closeExecution;

  const entryOrderId = normalizeOrderId(trade.exchangeOrderId);
  const recoveredEntryExecution = sanitizeActualExecutionEvidence(evidence.entryExecution);
  const persistedEntryExecution = sanitizeActualExecutionEvidence(trade.entryExecution);
  const entryExecution = recoveredEntryExecution?.orderId === entryOrderId
    ? recoveredEntryExecution
    : persistedEntryExecution?.orderId === entryOrderId
      ? persistedEntryExecution
      : undefined;
  if (entryExecution) trade.entryExecution = entryExecution;
  else delete trade.entryExecution;

  const prevAmount = positive(trade.amount);
  if (prevAmount === undefined) throw new Error('CLOSE_TRADE_AMOUNT_INVALID');
  const isFull = reconciliation.status === 'CONFIRMED_FULL_CLOSE';
  const totalContracts = isFull ? filledContracts : filledContracts + Number(trade.remainingContracts);
  const closedAmount = isFull
    ? prevAmount
    : Number((prevAmount * filledContracts / totalContracts).toFixed(2));
  if (!(closedAmount > 0) || (!isFull && !(prevAmount - closedAmount > 0))) {
    throw new Error('PARTIAL_CLOSE_ACCOUNTING_PRECISION_INVALID');
  }
  if (!trade.initialAmount) trade.initialAmount = prevAmount;
  if (!trade.initialMargin) trade.initialMargin = Number((trade.margin ?? prevAmount).toFixed(2));
  const closeEvent = {
    time: closeTime,
    type: 'CLOSE',
    price: closePrice,
    amount: closedAmount,
    creditedOnPartial: false,
    reconciled: true
  };
  trade.history = [...(trade.history || []), {
    ...closeEvent,
    ...createActualOrEstimatedCloseEventPnl({
      side: trade.side,
      entryPrice: trade.entryPrice,
      closePrice,
      closedAmount,
      leverage: trade.leverage,
      closedContracts: filledContracts,
      entryExecution,
      closeExecution: confirmedCloseExecution,
      estimate: () => ctx.getUnifiedTradeClosePnl(
        trade.side,
        trade.entryPrice,
        closePrice,
        closedAmount,
        trade.leverage,
        ctx.costModel
      )
    })
  }];
  if (!isFull) {
    trade.status = 'OPEN';
    trade.closeState = 'CONFIRMED_PARTIAL_CLOSE';
    trade.closeReason = 'RECONCILED_CONFIRMED_PARTIAL_CLOSE';
    trade.amount = Number((prevAmount - closedAmount).toFixed(2));
    trade.margin = trade.amount;
    const stageIndex = trade.closeStageIndex;
    if (Number.isInteger(stageIndex) && trade.tpStages?.[stageIndex]) {
      trade.tpStages[stageIndex] = {
        ...trade.tpStages[stageIndex],
        executed: true,
        closeState: 'CONFIRMED_PARTIAL_CLOSE',
        closeOrderId: orderId,
        closePrice,
        filledContracts,
        remainingContracts: trade.remainingContracts,
        closeConfirmedAt: now,
        closeNeedsReconciliation: false,
        ...(confirmedCloseExecution ? { closeExecution: confirmedCloseExecution } : {})
      };
      if (!confirmedCloseExecution) delete trade.tpStages[stageIndex].closeExecution;
    }
  } else {
    trade.status = 'CLOSED';
    trade.closeState = 'CONFIRMED_FULL_CLOSE';
    trade.closeTime = closeTime;
    trade.closeReason = 'RECONCILED_CONFIRMED_FULL_CLOSE';
    if (!trade.closeReasonCode || trade.closeReasonCode === 'UNKNOWN') trade.closeReasonCode = 'EXCHANGE_FILLED';
    trade.amount = 0;
    trade.margin = 0;
  }
  recomputeRealTradeNetPnl(trade, ctx);
  return trade;
}
