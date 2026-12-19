export const CONFIRMED_NET_FROM_ACTUAL_FILLS = 'CONFIRMED_NET_FROM_ACTUAL_FILLS' as const;
export const ESTIMATED_NET_FROM_ACTUAL_FILL = 'ESTIMATED_NET_FROM_ACTUAL_FILL' as const;
export const MIXED_ACTUAL_AND_ESTIMATED_NET = 'MIXED_ACTUAL_AND_ESTIMATED_NET' as const;

export type ActualEvidenceStatus = 'CONFIRMED' | 'UNAVAILABLE';

/** Sanitized, numeric-only execution evidence. Raw exchange payloads must never be stored here. */
export interface ActualExecutionEvidence {
  orderId: string;
  fillCount: number;
  filledContracts: number;
  averageFillPrice: number;
  firstFillAt: number;
  lastFillAt: number;
  notionalUsd?: number;
  notionalStatus: ActualEvidenceStatus;
  notionalReason?: string;
  feeUsd?: number;
  feeStatus: ActualEvidenceStatus;
  feeReason?: string;
}

export interface SettlementFill {
  orderId: string;
  price: number;
  contracts: number;
  timestamp: number;
  cost?: unknown;
  fee?: unknown;
  fees?: unknown;
}

export interface ActualCloseSettlement {
  pnlSource: typeof CONFIRMED_NET_FROM_ACTUAL_FILLS;
  grossPnlUsd: number;
  netPnlUsd: number;
  feeUsd: number;
  slippageUsd: 0;
  allocatedEntryNotionalUsd: number;
  closeNotionalUsd: number;
  allocatedEntryFeeUsd: number;
  closeFeeUsd: number;
  allocationRatio: number;
  closedContracts: number;
}

export type ActualCloseSettlementResult =
  | { status: 'CONFIRMED'; settlement: ActualCloseSettlement }
  | { status: 'UNAVAILABLE'; reason: string };

export interface EstimatedClosePnl {
  pnlUsd: number;
  grossPnlUsd?: number;
  feeUsd?: number;
  slippageUsd?: number;
}

export interface CloseEventPnlFields {
  realizedPnlUsd: number;
  grossPnlUsd: number;
  feeUsd: number;
  slippageUsd: number;
  pnlSource: typeof CONFIRMED_NET_FROM_ACTUAL_FILLS | typeof ESTIMATED_NET_FROM_ACTUAL_FILL;
  actualSettlementUnavailableReason?: string;
  actualEntryNotionalUsd?: number;
  actualCloseNotionalUsd?: number;
  actualEntryFeeUsd?: number;
  actualCloseFeeUsd?: number;
  actualEntryAllocationRatio?: number;
  closedContracts?: number;
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function positive(value: unknown): value is number {
  return finite(value) && value > 0;
}

function nonNegative(value: unknown): value is number {
  return finite(value) && value >= 0;
}

function normalizeOrderId(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (positive(value)) return String(value);
  return undefined;
}

function normalizeReason(value: unknown, fallback: string): string {
  return typeof value === 'string' && /^[A-Z0-9_:-]{1,96}$/.test(value) ? value : fallback;
}

export function quantitiesMatch(left: number, right: number): boolean {
  const tolerance = Math.max(1e-8, Math.max(Math.abs(left), Math.abs(right)) * 1e-6);
  return Math.abs(left - right) <= tolerance;
}

function summarizeFees(fill: SettlementFill): { status: ActualEvidenceStatus; value?: number; reason?: string } {
  // CCXT may expose both fields. `fees` is authoritative; never add `fee` on top of it.
  const hasFeesArray = fill.fees !== undefined && fill.fees !== null;
  const fees = hasFeesArray ? fill.fees : (fill.fee !== undefined && fill.fee !== null ? [fill.fee] : undefined);
  if (fees === undefined) return { status: 'UNAVAILABLE', reason: 'MISSING_FILL_FEE' };
  if (!Array.isArray(fees) || fees.length === 0) {
    return { status: 'UNAVAILABLE', reason: 'MISSING_OR_MALFORMED_FILL_FEES' };
  }

  let total = 0;
  for (const fee of fees) {
    if (!fee || typeof fee !== 'object' || !nonNegative((fee as any).cost)) {
      return { status: 'UNAVAILABLE', reason: 'MALFORMED_FILL_FEE' };
    }
    const currency = String((fee as any).currency || '').trim().toUpperCase();
    if (currency !== 'USDT') {
      return { status: 'UNAVAILABLE', reason: currency ? 'NON_USDT_FILL_FEE' : 'MISSING_FILL_FEE_CURRENCY' };
    }
    total += (fee as any).cost;
  }
  return finite(total) && total >= 0
    ? { status: 'CONFIRMED', value: total }
    : { status: 'UNAVAILABLE', reason: 'MALFORMED_FILL_FEE' };
}

/**
 * Builds sanitized evidence from fills whose order/symbol/side lineage was already validated.
 * Financial completeness is independent from lifecycle confirmation.
 */
export function buildActualExecutionEvidence(
  fills: SettlementFill[],
  expectedOrderId: string,
  expectedFilledContracts?: unknown
): ActualExecutionEvidence | undefined {
  const orderId = normalizeOrderId(expectedOrderId);
  if (!orderId || !Array.isArray(fills) || fills.length === 0) return undefined;

  let filledContracts = 0;
  let weightedPriceTotal = 0;
  let firstFillAt = Number.POSITIVE_INFINITY;
  let lastFillAt = 0;
  let notionalUsd = 0;
  let notionalStatus: ActualEvidenceStatus = 'CONFIRMED';
  let notionalReason: string | undefined;
  let feeUsd = 0;
  let feeStatus: ActualEvidenceStatus = 'CONFIRMED';
  let feeReason: string | undefined;

  for (const fill of fills) {
    if (
      normalizeOrderId(fill?.orderId) !== orderId ||
      !positive(fill?.price) ||
      !positive(fill?.contracts) ||
      !positive(fill?.timestamp)
    ) return undefined;

    filledContracts += fill.contracts;
    weightedPriceTotal += fill.price * fill.contracts;
    firstFillAt = Math.min(firstFillAt, fill.timestamp);
    lastFillAt = Math.max(lastFillAt, fill.timestamp);

    if (positive(fill.cost)) {
      notionalUsd += fill.cost;
    } else if (notionalStatus === 'CONFIRMED') {
      notionalStatus = 'UNAVAILABLE';
      notionalReason = fill.cost === undefined || fill.cost === null ? 'MISSING_FILL_COST' : 'MALFORMED_FILL_COST';
    }

    if (feeStatus === 'CONFIRMED') {
      const fee = summarizeFees(fill);
      if (fee.status === 'CONFIRMED') feeUsd += fee.value!;
      else {
        feeStatus = 'UNAVAILABLE';
        feeReason = fee.reason;
      }
    }
  }

  if (!positive(filledContracts) || !positive(weightedPriceTotal) || !positive(firstFillAt) || !positive(lastFillAt)) {
    return undefined;
  }
  if (expectedFilledContracts !== undefined) {
    if (!nonNegative(expectedFilledContracts) || !quantitiesMatch(expectedFilledContracts, filledContracts)) return undefined;
  }

  return {
    orderId,
    fillCount: fills.length,
    filledContracts,
    averageFillPrice: weightedPriceTotal / filledContracts,
    firstFillAt,
    lastFillAt,
    ...(notionalStatus === 'CONFIRMED' && positive(notionalUsd) ? { notionalUsd } : {}),
    notionalStatus: notionalStatus === 'CONFIRMED' && positive(notionalUsd) ? 'CONFIRMED' : 'UNAVAILABLE',
    ...(notionalStatus === 'UNAVAILABLE' || !positive(notionalUsd)
      ? { notionalReason: notionalReason || 'MALFORMED_FILL_COST' }
      : {}),
    ...(feeStatus === 'CONFIRMED' ? { feeUsd } : {}),
    feeStatus,
    ...(feeReason ? { feeReason } : {})
  };
}

/** Strict whitelist used before persistence or replay from the durable close journal. */
export function sanitizeActualExecutionEvidence(raw: any): ActualExecutionEvidence | undefined {
  const orderId = normalizeOrderId(raw?.orderId);
  const fillCount = raw?.fillCount;
  const filledContracts = raw?.filledContracts;
  const averageFillPrice = raw?.averageFillPrice;
  const firstFillAt = raw?.firstFillAt;
  const lastFillAt = raw?.lastFillAt;
  if (
    !orderId ||
    !Number.isInteger(fillCount) || fillCount <= 0 ||
    !positive(filledContracts) ||
    !positive(averageFillPrice) ||
    !positive(firstFillAt) ||
    !positive(lastFillAt) ||
    lastFillAt < firstFillAt
  ) return undefined;

  const notionalConfirmed = raw?.notionalStatus === 'CONFIRMED' && positive(raw?.notionalUsd);
  const feeConfirmed = raw?.feeStatus === 'CONFIRMED' && nonNegative(raw?.feeUsd);
  return {
    orderId,
    fillCount,
    filledContracts,
    averageFillPrice,
    firstFillAt,
    lastFillAt,
    ...(notionalConfirmed ? { notionalUsd: raw.notionalUsd } : {}),
    notionalStatus: notionalConfirmed ? 'CONFIRMED' : 'UNAVAILABLE',
    ...(!notionalConfirmed
      ? { notionalReason: normalizeReason(raw?.notionalReason, raw?.notionalStatus === 'CONFIRMED' ? 'MALFORMED_FILL_COST' : 'MISSING_FILL_COST') }
      : {}),
    ...(feeConfirmed ? { feeUsd: raw.feeUsd } : {}),
    feeStatus: feeConfirmed ? 'CONFIRMED' : 'UNAVAILABLE',
    ...(!feeConfirmed
      ? { feeReason: normalizeReason(raw?.feeReason, raw?.feeStatus === 'CONFIRMED' ? 'MALFORMED_FILL_FEE' : 'MISSING_FILL_FEE') }
      : {})
  };
}

/**
 * Revalidates persisted entry evidence at the settlement boundary. Besides stripping unknown
 * fields, this prevents evidence from another order/account being used for actual net PnL.
 * Only financial evidence is changed; trade/close lifecycle fields are untouched.
 */
export function sanitizeEntryExecutionForTrade(trade: any): ActualExecutionEvidence | undefined {
  if (!trade || typeof trade !== 'object') return undefined;
  const expectedOrderId = normalizeOrderId(trade.exchangeOrderId);
  const entry = sanitizeActualExecutionEvidence(trade.entryExecution);
  const confirmed = expectedOrderId && entry?.orderId === expectedOrderId ? entry : undefined;
  if (confirmed) trade.entryExecution = confirmed;
  else delete trade.entryExecution;
  return confirmed;
}

export function calculateActualCloseSettlement(
  side: unknown,
  entryRaw: unknown,
  closeRaw: unknown,
  closedContracts: unknown
): ActualCloseSettlementResult {
  if (side !== 'LONG' && side !== 'SHORT') return { status: 'UNAVAILABLE', reason: 'INVALID_TRADE_SIDE' };
  if (!positive(closedContracts)) return { status: 'UNAVAILABLE', reason: 'INVALID_CLOSED_CONTRACTS' };
  const entry = sanitizeActualExecutionEvidence(entryRaw);
  const close = sanitizeActualExecutionEvidence(closeRaw);
  if (!entry) return { status: 'UNAVAILABLE', reason: 'ENTRY_EXECUTION_EVIDENCE_MISSING' };
  if (!close) return { status: 'UNAVAILABLE', reason: 'CLOSE_EXECUTION_EVIDENCE_MISSING' };
  if (entry.notionalStatus !== 'CONFIRMED' || !positive(entry.notionalUsd)) {
    return { status: 'UNAVAILABLE', reason: entry.notionalReason || 'ENTRY_NOTIONAL_UNCONFIRMED' };
  }
  if (close.notionalStatus !== 'CONFIRMED' || !positive(close.notionalUsd)) {
    return { status: 'UNAVAILABLE', reason: close.notionalReason || 'CLOSE_NOTIONAL_UNCONFIRMED' };
  }
  if (entry.feeStatus !== 'CONFIRMED' || !nonNegative(entry.feeUsd)) {
    return { status: 'UNAVAILABLE', reason: entry.feeReason || 'ENTRY_FEE_UNCONFIRMED' };
  }
  if (close.feeStatus !== 'CONFIRMED' || !nonNegative(close.feeUsd)) {
    return { status: 'UNAVAILABLE', reason: close.feeReason || 'CLOSE_FEE_UNCONFIRMED' };
  }
  if (!quantitiesMatch(close.filledContracts, closedContracts)) {
    return { status: 'UNAVAILABLE', reason: 'CLOSE_FILL_QUANTITY_MISMATCH' };
  }
  if (closedContracts - entry.filledContracts > Math.max(1e-8, entry.filledContracts * 1e-6)) {
    return { status: 'UNAVAILABLE', reason: 'CLOSE_EXCEEDS_PROVEN_ENTRY_SIZE' };
  }

  const allocationRatio = closedContracts / entry.filledContracts;
  if (!positive(allocationRatio) || allocationRatio > 1 + 1e-6) {
    return { status: 'UNAVAILABLE', reason: 'INVALID_ENTRY_ALLOCATION_RATIO' };
  }
  const boundedRatio = Math.min(1, allocationRatio);
  const allocatedEntryNotionalUsd = entry.notionalUsd * boundedRatio;
  const allocatedEntryFeeUsd = entry.feeUsd * boundedRatio;
  const closeNotionalUsd = close.notionalUsd;
  const closeFeeUsd = close.feeUsd;
  const grossPnlUsd = side === 'LONG'
    ? closeNotionalUsd - allocatedEntryNotionalUsd
    : allocatedEntryNotionalUsd - closeNotionalUsd;
  const netPnlUsd = grossPnlUsd - allocatedEntryFeeUsd - closeFeeUsd;
  if (![grossPnlUsd, netPnlUsd, allocatedEntryNotionalUsd, allocatedEntryFeeUsd].every(finite)) {
    return { status: 'UNAVAILABLE', reason: 'NON_FINITE_ACTUAL_SETTLEMENT' };
  }

  return {
    status: 'CONFIRMED',
    settlement: {
      pnlSource: CONFIRMED_NET_FROM_ACTUAL_FILLS,
      grossPnlUsd,
      netPnlUsd,
      feeUsd: allocatedEntryFeeUsd + closeFeeUsd,
      slippageUsd: 0,
      allocatedEntryNotionalUsd,
      closeNotionalUsd,
      allocatedEntryFeeUsd,
      closeFeeUsd,
      allocationRatio: boundedRatio,
      closedContracts
    }
  };
}

export function createActualOrEstimatedCloseEventPnl(args: {
  side: string;
  entryPrice: number;
  closePrice: number;
  closedAmount: number;
  leverage: number;
  closedContracts: number;
  entryExecution?: unknown;
  closeExecution?: unknown;
  estimate: () => EstimatedClosePnl;
}): CloseEventPnlFields {
  const actual = calculateActualCloseSettlement(
    args.side,
    args.entryExecution,
    args.closeExecution,
    args.closedContracts
  );
  if (actual.status === 'CONFIRMED') {
    const value = actual.settlement;
    return {
      realizedPnlUsd: value.netPnlUsd,
      grossPnlUsd: value.grossPnlUsd,
      feeUsd: value.feeUsd,
      slippageUsd: 0,
      pnlSource: CONFIRMED_NET_FROM_ACTUAL_FILLS,
      actualEntryNotionalUsd: value.allocatedEntryNotionalUsd,
      actualCloseNotionalUsd: value.closeNotionalUsd,
      actualEntryFeeUsd: value.allocatedEntryFeeUsd,
      actualCloseFeeUsd: value.closeFeeUsd,
      actualEntryAllocationRatio: value.allocationRatio,
      closedContracts: value.closedContracts
    };
  }

  const estimated = args.estimate();
  return {
    realizedPnlUsd: estimated.pnlUsd,
    grossPnlUsd: finite(estimated.grossPnlUsd) ? estimated.grossPnlUsd : estimated.pnlUsd,
    feeUsd: nonNegative(estimated.feeUsd) ? estimated.feeUsd : 0,
    slippageUsd: nonNegative(estimated.slippageUsd) ? estimated.slippageUsd : 0,
    pnlSource: ESTIMATED_NET_FROM_ACTUAL_FILL,
    actualSettlementUnavailableReason: actual.reason
  };
}

function isUsableActualCloseEvent(event: any): boolean {
  if (event?.pnlSource !== CONFIRMED_NET_FROM_ACTUAL_FILLS) return false;
  if (
    !finite(event.realizedPnlUsd) ||
    !finite(event.grossPnlUsd) ||
    !nonNegative(event.feeUsd) ||
    event.slippageUsd !== 0 ||
    !nonNegative(event.actualEntryNotionalUsd) ||
    !nonNegative(event.actualCloseNotionalUsd) ||
    !nonNegative(event.actualEntryFeeUsd) ||
    !nonNegative(event.actualCloseFeeUsd) ||
    !positive(event.actualEntryAllocationRatio)
  ) return false;
  const expected = event.grossPnlUsd - event.feeUsd;
  return Math.abs(expected - event.realizedPnlUsd) <= Math.max(1e-7, Math.abs(expected) * 1e-8);
}

/**
 * Recomputes aggregate real-trade totals without overwriting confirmed actual CLOSE events.
 * Non-actual/legacy events deliberately use the supplied unified estimate as fallback.
 */
export function aggregateRealTradeClosePnl(
  trade: any,
  estimate: (event: any) => EstimatedClosePnl
): void {
  let pnlUsd = 0;
  let grossPnlUsd = 0;
  let feeUsd = 0;
  let slippageUsd = 0;
  let closeCount = 0;
  let actualCount = 0;

  trade.history = (Array.isArray(trade.history) ? trade.history : []).map((event: any) => {
    if (event?.type !== 'CLOSE') return event;
    closeCount += 1;
    if (isUsableActualCloseEvent(event)) {
      actualCount += 1;
      pnlUsd += event.realizedPnlUsd;
      grossPnlUsd += event.grossPnlUsd;
      feeUsd += event.feeUsd;
      return { ...event, slippageUsd: 0 };
    }

    const fallback = estimate(event);
    const realizedPnlUsd = finite(fallback.pnlUsd) ? fallback.pnlUsd : 0;
    const estimatedGross = finite(fallback.grossPnlUsd) ? fallback.grossPnlUsd : realizedPnlUsd;
    const estimatedFee = nonNegative(fallback.feeUsd) ? fallback.feeUsd : 0;
    const estimatedSlippage = nonNegative(fallback.slippageUsd) ? fallback.slippageUsd : 0;
    pnlUsd += realizedPnlUsd;
    grossPnlUsd += estimatedGross;
    feeUsd += estimatedFee;
    slippageUsd += estimatedSlippage;
    return {
      ...event,
      realizedPnlUsd,
      grossPnlUsd: estimatedGross,
      feeUsd: estimatedFee,
      slippageUsd: estimatedSlippage,
      pnlSource: ESTIMATED_NET_FROM_ACTUAL_FILL
    };
  });

  trade.pnl = Number(pnlUsd.toFixed(6));
  trade.grossPnlUsd = Number(grossPnlUsd.toFixed(6));
  trade.feeUsd = Number(feeUsd.toFixed(6));
  trade.slippageUsd = Number(slippageUsd.toFixed(6));
  const initialMargin = positive(trade.initialMargin)
    ? trade.initialMargin
    : positive(trade.initialAmount)
      ? trade.initialAmount
      : positive(trade.margin)
        ? trade.margin
        : positive(trade.amount)
          ? trade.amount
          : 0;
  trade.pnlPercent = initialMargin > 0 ? Number(((pnlUsd / initialMargin) * 100).toFixed(6)) : 0;
  trade.pnlSource = closeCount > 0 && actualCount === closeCount
    ? CONFIRMED_NET_FROM_ACTUAL_FILLS
    : actualCount > 0
      ? MIXED_ACTUAL_AND_ESTIMATED_NET
      : ESTIMATED_NET_FROM_ACTUAL_FILL;
}
