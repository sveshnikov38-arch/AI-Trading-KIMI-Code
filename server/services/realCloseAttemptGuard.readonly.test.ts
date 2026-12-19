import { describe, expect, it, vi } from 'vitest';
import { RealCloseAttemptGuard } from './realCloseAttemptGuard.ts';

describe('read-only close journal reconciliation lookup', () => {
  it('returns only sanitized finalized results and never executes a journal transaction', () => {
    const loadState = vi.fn(() => ({
      schemaVersion: 1,
      attempts: {
        finalized: {
          attemptKey: 'attempt::account', kind: 'FULL', closeAttemptId: 'attempt', symbol: 'BTC/USDT', side: 'LONG',
          accountFingerprint: 'fingerprint', status: 'FINALIZED', createdAt: 1, updatedAt: 2,
          result: {
            executionState: 'UNKNOWN', success: false, needsReconciliation: true, orderId: 'order-1',
            closeExecution: {
              orderId: 'order-1', fillCount: 1, filledContracts: 2, averageFillPrice: 110,
              firstFillAt: 1000, lastFillAt: 1000, notionalUsd: 220, notionalStatus: 'CONFIRMED',
              feeUsd: 0, feeStatus: 'CONFIRMED', fills: [{ info: 'must-not-leak' }]
            },
            apiKey: 'must-not-leak', config: { apiSecret: 'must-not-leak' }
          }
        },
        inFlight: {
          attemptKey: 'pending::account', kind: 'FULL', closeAttemptId: 'pending', symbol: 'BTC/USDT', side: 'LONG',
          accountFingerprint: 'fingerprint', status: 'IN_FLIGHT', createdAt: 1, updatedAt: 2
        }
      }
    }));
    const runTransaction = vi.fn();
    const guard = new RealCloseAttemptGuard({ loadState, runTransaction, getFilePath: () => 'memory' } as any);

    const finalized = guard.getFinalizedResultsForAttempt('attempt', 'BTC/USDT:USDT', 'LONG');
    expect(finalized).toHaveLength(1);
    expect(finalized[0].orderId).toBe('order-1');
    expect(finalized[0].closeExecution).toMatchObject({
      orderId: 'order-1', notionalUsd: 220, notionalStatus: 'CONFIRMED', feeUsd: 0, feeStatus: 'CONFIRMED'
    });
    expect(finalized[0].closeExecution).not.toHaveProperty('fills');
    expect(JSON.stringify(finalized)).not.toContain('must-not-leak');
    expect(guard.getFinalizedResultsForAttempt('pending', 'BTC/USDT', 'LONG')).toEqual([]);
    expect(loadState).toHaveBeenCalledTimes(2);
    expect(runTransaction).not.toHaveBeenCalled();
  });
});
