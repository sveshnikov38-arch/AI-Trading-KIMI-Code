import crypto from 'crypto';
import os from 'os';
import path from 'path';
import { AtomicStateStore } from '../atomicDbSaver.ts';
import { normalizeExchangeId } from './activeExchange.ts';
import { normalizeSymbolKey } from './realRiskGuard.ts';
import type { RealCloseExecutionState } from './realTradeEngine.ts';
import {
  sanitizeActualExecutionEvidence,
  type ActualExecutionEvidence
} from './actualFillSettlement.ts';

const MAX_JOURNAL_ENTRIES = 2000;
const VALID_EXECUTION_STATES = new Set<RealCloseExecutionState>([
  'CONFIRMED_FULL_CLOSE',
  'CONFIRMED_PARTIAL_CLOSE',
  'NOT_EXECUTED',
  'UNKNOWN'
]);

export type CloseAttemptKind = 'FULL' | 'PARTIAL';

export interface SanitizedCloseAttemptResult {
  accountName?: string;
  executionState: RealCloseExecutionState;
  success: boolean;
  orderId?: string;
  closePrice?: number;
  requestedContracts?: number;
  filledContracts?: number;
  remainingContracts?: number;
  closedContracts?: number;
  needsReconciliation: boolean;
  reason?: string;
  error?: string;
  warning?: string;
  orderCleanupPending?: boolean;
  closeAttemptId?: string;
  correlationId?: string;
  closeExecution?: ActualExecutionEvidence;
}

export interface CloseAttemptJournalRecord {
  attemptKey: string;
  kind: CloseAttemptKind;
  closeAttemptId: string;
  symbol: string;
  side: 'LONG' | 'SHORT';
  operationFingerprint?: string;
  accountFingerprint: string;
  accountName?: string;
  status: 'IN_FLIGHT' | 'FINALIZED';
  createdAt: number;
  updatedAt: number;
  result?: SanitizedCloseAttemptResult;
}

export interface CloseAttemptExecutionParams {
  kind: CloseAttemptKind;
  closeAttemptId: string;
  symbol: string;
  side: 'LONG' | 'SHORT';
  accountFingerprint: string;
  accountName?: string;
  correlationId?: string;
  ratio?: number;
  requestedContracts?: number;
}

function computeOperationFingerprint(params: CloseAttemptExecutionParams): string {
  const canonical = JSON.stringify({
    kind: params.kind,
    symbol: params.symbol.trim().toUpperCase(),
    side: params.side,
    ratio: params.kind === 'PARTIAL' && typeof params.ratio === 'number' && Number.isFinite(params.ratio)
      ? params.ratio
      : null,
    requestedContracts:
      typeof params.requestedContracts === 'number' && Number.isFinite(params.requestedContracts)
        ? params.requestedContracts
        : null
  });
  return crypto.createHash('sha256').update(`weex_close_operation_v1:${canonical}`).digest('hex').slice(0, 32);
}

function conflictingAttemptResult(params: CloseAttemptExecutionParams): SanitizedCloseAttemptResult {
  return sanitizeCloseAttemptResult({
    ...(params.accountName ? { accountName: params.accountName } : {}),
    executionState: 'UNKNOWN',
    success: false,
    needsReconciliation: true,
    reason: 'CLOSE_ATTEMPT_CONFLICT',
    error: 'closeAttemptId was already used with different close parameters; no new order was submitted',
    closeAttemptId: params.closeAttemptId,
    ...(params.correlationId ? { correlationId: params.correlationId } : {})
  });
}

interface CloseAttemptJournalState {
  schemaVersion: 1;
  attempts: Record<string, CloseAttemptJournalRecord>;
  stateRevision?: number;
  updatedAt?: number;
}

export function normalizeCloseAttemptId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 160) : undefined;
}

export function generateCloseAttemptId(kind: CloseAttemptKind): string {
  const prefix = kind === 'PARTIAL' ? 'rpclose' : 'rclose';
  return `${prefix}_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
}

export function computeAccountFingerprint(account: {
  exchange?: string;
  apiKey?: string;
  id?: string;
}): string {
  const normEx = normalizeExchangeId(account?.exchange || 'weex');
  const keyPart = typeof account?.apiKey === 'string' && account.apiKey.trim()
    ? account.apiKey.trim()
    : (typeof account?.id === 'string' && account.id.trim() ? account.id.trim() : 'default');
  return crypto
    .createHash('sha256')
    .update(`weex_close_guard_v1:${normEx}:${keyPart}`)
    .digest('hex')
    .slice(0, 24);
}

function sanitizeShortText(raw: unknown, maxLen: number): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  let msg: string;
  if (typeof raw === 'string') {
    msg = raw;
  } else if (raw instanceof Error) {
    msg = raw.message || raw.name;
  } else if (typeof raw === 'object') {
    const candidate = (raw as any).message ?? (raw as any).error ?? (raw as any).reason;
    msg = typeof candidate === 'string' ? candidate : '[error object]';
  } else {
    msg = String(raw);
  }
  const trimmed = msg.trim();
  return trimmed.length > 0 ? trimmed.slice(0, maxLen) : undefined;
}

function sanitizeNormalizedOrderId(raw: unknown): string | undefined {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return String(raw);
  }
  return undefined;
}

export function sanitizeCloseAttemptResult(raw: any): SanitizedCloseAttemptResult {
  const rawState = raw?.executionState;
  const executionState: RealCloseExecutionState = VALID_EXECUTION_STATES.has(rawState)
    ? rawState
    : (raw?.success === true ? 'CONFIRMED_FULL_CLOSE' : (raw?.needsReconciliation === true ? 'UNKNOWN' : 'NOT_EXECUTED'));

  const orderId = sanitizeNormalizedOrderId(raw?.orderId);
  const closePrice =
    typeof raw?.closePrice === 'number' && Number.isFinite(raw.closePrice) && raw.closePrice > 0
      ? raw.closePrice
      : undefined;
  const requestedContracts =
    typeof raw?.requestedContracts === 'number' && Number.isFinite(raw.requestedContracts) && raw.requestedContracts >= 0
      ? raw.requestedContracts
      : undefined;
  const filledContracts =
    typeof raw?.filledContracts === 'number' && Number.isFinite(raw.filledContracts) && raw.filledContracts >= 0
      ? raw.filledContracts
      : undefined;
  const remainingContracts =
    typeof raw?.remainingContracts === 'number' && Number.isFinite(raw.remainingContracts) && raw.remainingContracts >= 0
      ? raw.remainingContracts
      : undefined;
  const closedContracts =
    typeof raw?.closedContracts === 'number' && Number.isFinite(raw.closedContracts) && raw.closedContracts >= 0
      ? raw.closedContracts
      : undefined;

  const accountName = sanitizeShortText(raw?.accountName, 120);
  const reason = sanitizeShortText(raw?.reason, 160);
  const error = sanitizeShortText(raw?.error, 500);
  const warning = sanitizeShortText(raw?.warning, 500);
  const closeAttemptId = normalizeCloseAttemptId(raw?.closeAttemptId);
  const correlationId = normalizeCloseAttemptId(raw?.correlationId);
  const closeExecution = sanitizeActualExecutionEvidence(raw?.closeExecution);

  return {
    ...(accountName ? { accountName } : {}),
    executionState,
    success: raw?.success === true,
    ...(orderId !== undefined ? { orderId } : {}),
    ...(closePrice !== undefined ? { closePrice } : {}),
    ...(requestedContracts !== undefined ? { requestedContracts } : {}),
    ...(filledContracts !== undefined ? { filledContracts } : {}),
    ...(remainingContracts !== undefined ? { remainingContracts } : {}),
    ...(closedContracts !== undefined ? { closedContracts } : {}),
    needsReconciliation: Boolean(raw?.needsReconciliation),
    ...(reason ? { reason } : {}),
    ...(error ? { error } : {}),
    ...(warning ? { warning } : {}),
    ...(raw?.orderCleanupPending === true ? { orderCleanupPending: true } : {}),
    ...(closeAttemptId ? { closeAttemptId } : {}),
    ...(correlationId ? { correlationId } : {}),
    ...(closeExecution ? { closeExecution } : {})
  };
}

function normalizeJournalState(raw: any): CloseAttemptJournalState {
  const attempts: Record<string, CloseAttemptJournalRecord> = {};
  if (raw && typeof raw === 'object' && raw.attempts && typeof raw.attempts === 'object') {
    for (const [k, v] of Object.entries(raw.attempts)) {
      if (v && typeof v === 'object') {
        attempts[k] = v as CloseAttemptJournalRecord;
      }
    }
  }
  return {
    schemaVersion: 1,
    attempts
  };
}

function pruneFinalizedAttemptsIfNeeded(
  attempts: Record<string, CloseAttemptJournalRecord>,
  maxEntries: number
): Record<string, CloseAttemptJournalRecord> {
  const keys = Object.keys(attempts);
  if (keys.length < maxEntries) {
    return { ...attempts };
  }
  const finalizedKeys = keys
    .filter((k) => attempts[k]?.status === 'FINALIZED')
    .sort((a, b) => (attempts[a]?.updatedAt || 0) - (attempts[b]?.updatedAt || 0));

  const next = { ...attempts };
  let excess = keys.length - maxEntries + 1;
  for (const key of finalizedKeys) {
    if (excess <= 0) break;
    delete next[key];
    excess--;
  }
  return next;
}

export function resolveDefaultCloseAttemptsPath(): string {
  const envPath = normalizeCloseAttemptId(process.env.REAL_CLOSE_ATTEMPTS_PATH);
  if (envPath) {
    return path.resolve(envPath);
  }
  if (process.env.VITEST || process.env.NODE_ENV === 'test' || process.env.TEST_MODE === '1') {
    return path.join(os.tmpdir(), `weex-close-attempts-test-${process.pid}.json`);
  }
  return path.join(process.cwd(), 'data', 'real_close_attempts.json');
}

export class RealCloseAttemptGuard {
  private readonly store: AtomicStateStore;
  private readonly inFlightPromises = new Map<string, {
    operationFingerprint: string;
    result: Promise<SanitizedCloseAttemptResult>;
  }>();

  constructor(store?: AtomicStateStore) {
    this.store = store || new AtomicStateStore(resolveDefaultCloseAttemptsPath(), { maxBackups: 3 });
  }

  public getStoreFilePath(): string {
    return this.store.getFilePath();
  }

  /** Read-only lookup for reconciliation. Never reserves, finalizes or writes an attempt. */
  public getFinalizedResultsForAttempt(
    closeAttemptId: unknown,
    symbol: unknown,
    side: unknown
  ): SanitizedCloseAttemptResult[] {
    const id = normalizeCloseAttemptId(closeAttemptId);
    const normalizedSide = side === 'LONG' || side === 'SHORT' ? side : undefined;
    const normalizedSymbol = normalizeSymbolKey(String(symbol || ''));
    if (!id || !normalizedSide || !normalizedSymbol) return [];
    const state = normalizeJournalState(this.store.loadState<CloseAttemptJournalState>({ schemaVersion: 1, attempts: {} }));
    const results: SanitizedCloseAttemptResult[] = [];
    for (const record of Object.values(state.attempts)) {
      if (record?.status !== 'FINALIZED' || record.closeAttemptId !== id || record.side !== normalizedSide) continue;
      if (normalizeSymbolKey(String(record.symbol || '')) !== normalizedSymbol) continue;
      const sanitized = sanitizeCloseAttemptResult(record.result);
      if (sanitized) results.push(sanitized);
    }
    return results;
  }

  public async executeAccountAttempt(
    params: CloseAttemptExecutionParams,
    runner: () => Promise<SanitizedCloseAttemptResult>
  ): Promise<SanitizedCloseAttemptResult> {
    const attemptKey = `${params.closeAttemptId}::${params.accountFingerprint}`;
    const operationFingerprint = computeOperationFingerprint(params);
    const active = this.inFlightPromises.get(attemptKey);
    if (active) {
      return active.operationFingerprint === operationFingerprint
        ? active.result
        : conflictingAttemptResult(params);
    }

    const runPromise = this.runReservedAttempt(attemptKey, params, operationFingerprint, runner).finally(() => {
      if (this.inFlightPromises.get(attemptKey)?.result === runPromise) {
        this.inFlightPromises.delete(attemptKey);
      }
    });

    // Register synchronously before awaiting disk transaction so concurrent duplicates join immediately.
    this.inFlightPromises.set(attemptKey, { operationFingerprint, result: runPromise });
    return runPromise;
  }

  private async runReservedAttempt(
    attemptKey: string,
    params: CloseAttemptExecutionParams,
    operationFingerprint: string,
    runner: () => Promise<SanitizedCloseAttemptResult>
  ): Promise<SanitizedCloseAttemptResult> {
    let reserveOutcome:
      | { action: 'REPLAY_FINALIZED'; result: SanitizedCloseAttemptResult }
      | { action: 'FAIL_CLOSED_IN_FLIGHT' }
      | { action: 'CONFLICT' }
      | { action: 'RESERVED' };

    try {
      const tx = await this.store.runTransaction<
        | { action: 'REPLAY_FINALIZED'; result: SanitizedCloseAttemptResult }
        | { action: 'FAIL_CLOSED_IN_FLIGHT' }
        | { action: 'CONFLICT' }
        | { action: 'RESERVED' }
      >((rawState) => {
        const state = normalizeJournalState(rawState);
        const existing = state.attempts[attemptKey];
        if (existing) {
          // Legacy unfinished records have no operation fingerprint. They remain
          // fail-closed regardless of parameters; no exchange call is permitted.
          if (existing.status === 'IN_FLIGHT' && !existing.operationFingerprint) {
            return {
              kind: 'ABORT',
              result: { action: 'FAIL_CLOSED_IN_FLIGHT' }
            };
          }
          if (existing.operationFingerprint !== operationFingerprint) {
            return {
              kind: 'ABORT',
              result: { action: 'CONFLICT' }
            };
          }
          if (existing.status === 'FINALIZED' && existing.result) {
            return {
              kind: 'ABORT',
              result: {
                action: 'REPLAY_FINALIZED',
                result: sanitizeCloseAttemptResult({
                  ...existing.result,
                  ...(params.accountName ? { accountName: existing.result.accountName || params.accountName } : {}),
                  closeAttemptId: params.closeAttemptId,
                  ...(params.correlationId ? { correlationId: params.correlationId } : {})
                })
              }
            };
          }
          return {
            kind: 'ABORT',
            result: { action: 'FAIL_CLOSED_IN_FLIGHT' }
          };
        }

        const now = Date.now();
        const nextAttempts = pruneFinalizedAttemptsIfNeeded(state.attempts, MAX_JOURNAL_ENTRIES);
        nextAttempts[attemptKey] = {
          attemptKey,
          kind: params.kind,
          closeAttemptId: params.closeAttemptId,
          symbol: params.symbol,
          side: params.side,
          accountFingerprint: params.accountFingerprint,
          operationFingerprint,
          ...(params.accountName ? { accountName: params.accountName } : {}),
          status: 'IN_FLIGHT',
          createdAt: now,
          updatedAt: now
        };
        return {
          kind: 'COMMIT',
          state: {
            schemaVersion: 1,
            attempts: nextAttempts
          },
          result: { action: 'RESERVED' }
        };
      });
      reserveOutcome = tx.outcome.result;
    } catch (reserveErr: any) {
      return sanitizeCloseAttemptResult({
        ...(params.accountName ? { accountName: params.accountName } : {}),
        executionState: 'NOT_EXECUTED',
        success: false,
        needsReconciliation: false,
        reason: 'CLOSE_ATTEMPT_RESERVATION_FAILED',
        error: sanitizeShortText(reserveErr, 500) || 'Failed to persist durable closeAttemptId reservation',
        closeAttemptId: params.closeAttemptId,
        ...(params.correlationId ? { correlationId: params.correlationId } : {})
      });
    }

    if (reserveOutcome.action === 'REPLAY_FINALIZED') {
      return reserveOutcome.result;
    }

    if (reserveOutcome.action === 'CONFLICT') {
      return conflictingAttemptResult(params);
    }

    if (reserveOutcome.action === 'FAIL_CLOSED_IN_FLIGHT') {
      return sanitizeCloseAttemptResult({
        ...(params.accountName ? { accountName: params.accountName } : {}),
        executionState: 'UNKNOWN',
        success: false,
        needsReconciliation: true,
        reason: 'CLOSE_ATTEMPT_IN_FLIGHT_OR_UNFINALIZED',
        error: `Close attempt ${params.closeAttemptId} remained IN_FLIGHT without finalized proof; blocking duplicate close order until reconciliation`,
        closeAttemptId: params.closeAttemptId,
        ...(params.correlationId ? { correlationId: params.correlationId } : {})
      });
    }

    let rawResult: any;
    try {
      rawResult = await runner();
    } catch (runnerErr: any) {
      rawResult = {
        ...(params.accountName ? { accountName: params.accountName } : {}),
        executionState: 'UNKNOWN',
        success: false,
        needsReconciliation: true,
        reason: 'ORDER_OUTCOME_UNKNOWN',
        error: sanitizeShortText(runnerErr, 500) || 'Unexpected error during reserved close execution'
      };
    }

    const sanitized = sanitizeCloseAttemptResult({
      ...rawResult,
      ...(params.accountName && !rawResult?.accountName ? { accountName: params.accountName } : {}),
      closeAttemptId: params.closeAttemptId,
      ...(params.correlationId ? { correlationId: params.correlationId } : {})
    });

    try {
      await this.store.runTransaction((rawState) => {
        const state = normalizeJournalState(rawState);
        const now = Date.now();
        const prev = state.attempts[attemptKey];
        const nextAttempts = {
          ...state.attempts,
          [attemptKey]: {
            attemptKey,
            kind: params.kind,
            closeAttemptId: params.closeAttemptId,
            symbol: params.symbol,
            side: params.side,
            accountFingerprint: params.accountFingerprint,
            operationFingerprint,
            ...(params.accountName ? { accountName: params.accountName } : {}),
            status: 'FINALIZED' as const,
            createdAt: prev?.createdAt || now,
            updatedAt: now,
            result: sanitized
          }
        };
        return {
          kind: 'COMMIT',
          state: {
            schemaVersion: 1,
            attempts: nextAttempts
          },
          result: true
        };
      });
    } catch {
      // Keeping IN_FLIGHT on finalize failure prevents duplicate createOrder on subsequent retries/restarts.
    }

    return sanitized;
  }
}

let defaultCloseAttemptGuard: RealCloseAttemptGuard | null = null;
let defaultCloseAttemptGuardPath: string | null = null;

export function getDefaultRealCloseAttemptGuard(): RealCloseAttemptGuard {
  const expectedPath = resolveDefaultCloseAttemptsPath();
  if (!defaultCloseAttemptGuard || defaultCloseAttemptGuardPath !== expectedPath) {
    defaultCloseAttemptGuard = new RealCloseAttemptGuard(
      new AtomicStateStore(expectedPath, { maxBackups: 3 })
    );
    defaultCloseAttemptGuardPath = expectedPath;
  }
  return defaultCloseAttemptGuard;
}

export function resetRealCloseAttemptGuardForTest(): void {
  defaultCloseAttemptGuard = null;
  defaultCloseAttemptGuardPath = null;
}
