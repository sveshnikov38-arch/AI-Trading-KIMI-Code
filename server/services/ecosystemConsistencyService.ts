export type EcosystemConsistencyIssueCode =
  | 'DUPLICATE_TRADE_ID'
  | 'DUPLICATE_CORRELATION_ID'
  | 'ACTIVE_TRADE_DECISION_MISSING'
  | 'HISTORICAL_DECISION_NOT_RETAINED'
  | 'TRADE_DECISION_NOT_RETAINED'
  | 'ACTIVE_DECISION_TRADE_MISSING'
  | 'BUNDLE_TRADE_NOT_RETAINED'
  | 'TRADE_LINEAGE_MISMATCH'
  | 'PAPER_REAL_MISMATCH'
  | 'DECISION_LIFECYCLE_MISMATCH'
  | 'DECISION_PROJECTION_MISMATCH'
  | 'AGENT_CONTEXT_MISMATCH'
  | 'DUPLICATE_AGENT_DECISION_ID'
  | 'COMMITTEE_AGENT_LINEAGE_MISSING'
  | 'DUPLICATE_CLOSE_EVENT_ID';

export interface EcosystemConsistencyIssue {
  severity: 'ERROR' | 'WARNING';
  code: EcosystemConsistencyIssueCode;
  message: string;
  tradeId?: string;
  correlationId?: string;
}

export interface EcosystemConsistencyReport {
  status: 'CONSISTENT' | 'CONSISTENT_WITH_WARNINGS' | 'CONFLICTS_DETECTED';
  coverage: 'COMPLETE' | 'PARTIAL_LINEAGE';
  checkedAt: number;
  stateRevision: number;
  summary: {
    tradeRecords: number;
    tradeProjections: number;
    mirroredTradeRecords: number;
    decisionBundles: number;
    linkedTrades: number;
    closeEvents: number;
    errors: number;
    warnings: number;
    truncatedIssues: number;
  };
  issues: EcosystemConsistencyIssue[];
}

export interface EcosystemConsistencyOptions {
  now?: () => number;
  maxIssues?: number;
}

const ACTIVE_TRADE_STATUSES = new Set(['PENDING_OPEN', 'OPEN', 'OPEN_UNKNOWN']);
const ACTIVE_BUNDLE_STATUSES = new Set(['PENDING_OPEN', 'OPEN', 'OPEN_UNKNOWN']);

function asRecords(value: unknown): Record<string, any>[] {
  return Array.isArray(value)
    ? value.filter(item => item && typeof item === 'object' && !Array.isArray(item))
    : [];
}

function normalizedLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 100;
  return Math.min(500, Math.max(1, Math.floor(Number(value))));
}

function valuesConflict(left: unknown, right: unknown): boolean {
  return left !== undefined && left !== null && left !== '' &&
    right !== undefined && right !== null && right !== '' && left !== right;
}

/**
 * Builds a privacy-safe, read-only cross-section consistency projection. Missing
 * historical records are warnings because bounded retention is legitimate;
 * missing active lineage and contradictory retained records are errors.
 */
export function buildEcosystemConsistencyReport(
  state: Record<string, any> | null | undefined,
  options: EcosystemConsistencyOptions = {}
): EcosystemConsistencyReport {
  const now = options.now || Date.now;
  const maxIssues = normalizedLimit(options.maxIssues);
  const safeState = state && typeof state === 'object' ? state : {};
  const trades = [...asRecords(safeState.trades), ...asRecords(safeState.history)];
  const bundles = asRecords(safeState.decisionBundles);
  const closeEvents = asRecords(safeState.paperCloseLog);
  const issues: EcosystemConsistencyIssue[] = [];
  let errors = 0;
  let warnings = 0;
  let truncatedIssues = 0;
  let linkedTrades = 0;
  let mirroredTradeRecords = 0;

  const addIssue = (issue: EcosystemConsistencyIssue) => {
    if (issue.severity === 'ERROR') errors++;
    else warnings++;
    if (issues.length < maxIssues) issues.push(issue);
    else truncatedIssues++;
  };

  const tradeMap = new Map<string, Record<string, any>>();
  for (const trade of trades) {
    const tradeId = typeof trade.id === 'string' && trade.id.trim() ? trade.id : undefined;
    if (!tradeId) continue;
    if (tradeMap.has(tradeId)) {
      const existing = tradeMap.get(tradeId)!;
      const projectionFields = ['status', 'correlationId', 'committeeDecisionId', 'stateRevision', 'isReal', 'closeTime'] as const;
      const conflictingFields = projectionFields.filter(field => valuesConflict(existing[field], trade[field]));
      if (conflictingFields.length > 0) {
        addIssue({
          severity: 'ERROR',
          code: 'DUPLICATE_TRADE_ID',
          message: `Проекции одного tradeId расходятся: ${conflictingFields.join(', ')}`,
          tradeId,
          ...(typeof trade.correlationId === 'string' ? { correlationId: trade.correlationId } : {})
        });
      } else {
        // trades/history may legitimately expose the same canonical record.
        mirroredTradeRecords++;
      }
      continue;
    }
    tradeMap.set(tradeId, trade);
  }

  const bundleMap = new Map<string, Record<string, any>>();
  for (const bundle of bundles) {
    const correlationId = typeof bundle.correlationId === 'string' && bundle.correlationId.trim()
      ? bundle.correlationId
      : undefined;
    if (!correlationId) continue;
    if (bundleMap.has(correlationId)) {
      addIssue({
        severity: 'ERROR',
        code: 'DUPLICATE_CORRELATION_ID',
        message: 'Несколько decision bundles используют один correlationId',
        correlationId,
        ...(typeof bundle.finalTradeId === 'string' ? { tradeId: bundle.finalTradeId } : {})
      });
      continue;
    }
    bundleMap.set(correlationId, bundle);
  }

  for (const trade of tradeMap.values()) {
    const tradeId = String(trade.id);
    const correlationId = typeof trade.correlationId === 'string' ? trade.correlationId : '';
    if (!correlationId) continue;
    const bundle = bundleMap.get(correlationId);
    if (!bundle) {
      const active = ACTIVE_TRADE_STATUSES.has(String(trade.status || '').toUpperCase());
      addIssue({
        severity: active ? 'ERROR' : 'WARNING',
        code: active ? 'ACTIVE_TRADE_DECISION_MISSING' : 'TRADE_DECISION_NOT_RETAINED',
        message: active
          ? 'Активная сделка не имеет обязательного decision bundle'
          : 'Decision bundle исторической сделки отсутствует или вытеснен retention',
        tradeId,
        correlationId
      });
      continue;
    }

    linkedTrades++;
    for (const field of ['signalId', 'strategyId', 'strategyVersion'] as const) {
      if (valuesConflict(trade[field], bundle[field])) {
        addIssue({
          severity: 'ERROR',
          code: 'TRADE_LINEAGE_MISMATCH',
          message: `Сделка и decision bundle расходятся в поле ${field}`,
          tradeId,
          correlationId
        });
      }
    }
    if (valuesConflict(trade.committeeDecisionId, bundle.committeeEnvelope?.decisionId)) {
      addIssue({
        severity: 'ERROR',
        code: 'TRADE_LINEAGE_MISMATCH',
        message: 'committeeDecisionId сделки не совпадает с решением единого арбитра',
        tradeId,
        correlationId
      });
    }
    if (typeof trade.isReal === 'boolean' && typeof bundle.tradeIntent?.isReal === 'boolean' &&
        trade.isReal !== bundle.tradeIntent.isReal) {
      addIssue({
        severity: 'ERROR',
        code: 'PAPER_REAL_MISMATCH',
        message: 'PAPER/REAL режим сделки противоречит execution projection',
        tradeId,
        correlationId
      });
    }
  }

  for (const bundle of bundles) {
    const correlationId = typeof bundle.correlationId === 'string' ? bundle.correlationId : undefined;
    const finalTradeId = typeof bundle.finalTradeId === 'string' ? bundle.finalTradeId : undefined;
    const trade = finalTradeId ? tradeMap.get(finalTradeId) : undefined;

    if (finalTradeId && !trade) {
      const active = ACTIVE_BUNDLE_STATUSES.has(String(bundle.lifecycleStatus || '').toUpperCase());
      addIssue({
        severity: active ? 'ERROR' : 'WARNING',
        code: active ? 'ACTIVE_DECISION_TRADE_MISSING' : 'BUNDLE_TRADE_NOT_RETAINED',
        message: active
          ? 'Активный decision bundle ссылается на отсутствующую сделку'
          : 'Торговая запись bundle отсутствует или вытеснена retention',
        tradeId: finalTradeId,
        ...(correlationId ? { correlationId } : {})
      });
    }

    if (trade && correlationId) {
      const bundleStatus = String(bundle.lifecycleStatus || '').toUpperCase();
      const tradeStatus = String(trade.status || '').toUpperCase();
      if (bundleStatus && tradeStatus && bundleStatus !== tradeStatus) {
        addIssue({
          severity: 'ERROR',
          code: 'DECISION_LIFECYCLE_MISMATCH',
          message: `Lifecycle расходится: bundle=${bundleStatus}, trade=${tradeStatus}`,
          tradeId: String(trade.id),
          correlationId
        });
      }
      if (bundle.tradeResult?.tradeId !== undefined && bundle.tradeResult.tradeId !== trade.id) {
        addIssue({
          severity: 'ERROR',
          code: 'DECISION_PROJECTION_MISMATCH',
          message: 'tradeResult ссылается на другую сделку',
          tradeId: String(trade.id),
          correlationId
        });
      }
      if (bundleStatus && bundleStatus !== 'CLOSED' && bundle.tradeResult?.status &&
          String(bundle.tradeResult.status).toUpperCase() !== bundleStatus) {
        addIssue({
          severity: 'ERROR',
          code: 'DECISION_PROJECTION_MISMATCH',
          message: 'tradeResult не соответствует активному lifecycle bundle',
          tradeId: String(trade.id),
          correlationId
        });
      }
    }

    const hunter = bundle.hunterEnvelope;
    const bear = bundle.bearEnvelope;
    const committee = bundle.committeeEnvelope;
    const envelopes = [hunter, bear, committee].filter(item => item && typeof item === 'object');
    for (let leftIndex = 0; leftIndex < envelopes.length; leftIndex++) {
      for (let rightIndex = leftIndex + 1; rightIndex < envelopes.length; rightIndex++) {
        const left = envelopes[leftIndex];
        const right = envelopes[rightIndex];
        for (const field of ['signalId', 'proposedTradeId', 'correlationId', 'stateRevision', 'strategyId', 'strategyVersion'] as const) {
          if (valuesConflict(left[field], right[field])) {
            addIssue({
              severity: 'ERROR',
              code: 'AGENT_CONTEXT_MISMATCH',
              message: `Контекст решений агентов расходится в поле ${field}`,
              ...(finalTradeId ? { tradeId: finalTradeId } : {}),
              ...(correlationId ? { correlationId } : {})
            });
          }
        }
      }
    }

    if (hunter?.decisionId && bear?.decisionId && hunter.decisionId === bear.decisionId) {
      addIssue({
        severity: 'ERROR',
        code: 'DUPLICATE_AGENT_DECISION_ID',
        message: 'Hunter и Bear используют один decisionId',
        ...(finalTradeId ? { tradeId: finalTradeId } : {}),
        ...(correlationId ? { correlationId } : {})
      });
    }

    if (Array.isArray(committee?.agentDecisionIds)) {
      for (const envelope of [hunter, bear]) {
        if (envelope?.decisionId && !committee.agentDecisionIds.includes(envelope.decisionId)) {
          addIssue({
            severity: 'ERROR',
            code: 'COMMITTEE_AGENT_LINEAGE_MISSING',
            message: 'Арбитр не содержит ссылку на решение независимого агента',
            ...(finalTradeId ? { tradeId: finalTradeId } : {}),
            ...(correlationId ? { correlationId } : {})
          });
        }
      }
    }
  }

  const closeEventIds = new Set<string>();
  for (const event of closeEvents) {
    const closeEventId = typeof event.closeEventId === 'string' ? event.closeEventId : '';
    if (!closeEventId) continue;
    if (closeEventIds.has(closeEventId)) {
      addIssue({
        severity: 'ERROR',
        code: 'DUPLICATE_CLOSE_EVENT_ID',
        message: 'Один closeEventId встречается в журнале более одного раза',
        ...(typeof event.tradeId === 'string' ? { tradeId: event.tradeId } : {})
      });
    }
    closeEventIds.add(closeEventId);
  }

  const status = errors > 0
    ? 'CONFLICTS_DETECTED'
    : warnings > 0
      ? 'CONSISTENT_WITH_WARNINGS'
      : 'CONSISTENT';

  return {
    status,
    coverage: warnings > 0 ? 'PARTIAL_LINEAGE' : 'COMPLETE',
    checkedAt: now(),
    stateRevision: Number.isSafeInteger(safeState.stateRevision) ? safeState.stateRevision : 0,
    summary: {
      tradeRecords: tradeMap.size,
      tradeProjections: trades.length,
      mirroredTradeRecords,
      decisionBundles: bundles.length,
      linkedTrades,
      closeEvents: closeEventIds.size,
      errors,
      warnings,
      truncatedIssues
    },
    issues
  };
}
