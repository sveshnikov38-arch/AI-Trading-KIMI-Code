export interface StateMessage<T = any> {
  type: 'STATE_UPDATE' | 'STATE_SYNC_REQUEST' | 'STATE_RESET';
  entity: 'trades' | 'tradeHistory' | 'settings' | 'knowledge' | 'committeeHistory' | 'mainState' | 'marketState';
  revision: number;
  emittedAt: number;
  sender: string;
  payload: T;
}

export interface SyncStateResult<T> {
  accepted: boolean;
  newRevision: number;
  reason?: string;
  updatedState?: T;
}

function currentRevisionOf(state: { stateRevision?: number } | null | undefined): number {
  const revision = state?.stateRevision;
  return Number.isSafeInteger(revision) && Number(revision) >= 0 ? Number(revision) : 0;
}

function reject<T>(currentState: T, reason: string): SyncStateResult<T> {
  return {
    accepted: false,
    newRevision: currentRevisionOf(currentState as any),
    reason
  };
}

/**
 * Validates and applies a versioned state message from worker/IPC.
 * Every mutation, including STATE_RESET, follows the same monotonic revision
 * and timestamp rules. Payload metadata cannot contradict the envelope.
 */
export function processIncomingStateMessage<T extends { stateRevision?: number; updatedAt?: number }>(
  currentState: T,
  message: StateMessage<T>
): SyncStateResult<T> {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return reject(currentState, 'Invalid message object');
  }
  if (!['STATE_UPDATE', 'STATE_SYNC_REQUEST', 'STATE_RESET'].includes(message.type)) {
    return reject(currentState, 'Invalid message type');
  }
  if (typeof message.entity !== 'string' || !message.entity.trim()) {
    return reject(currentState, 'Invalid state entity');
  }
  if (typeof message.sender !== 'string' || !message.sender.trim()) {
    return reject(currentState, 'Invalid message sender');
  }
  if (!message.payload || typeof message.payload !== 'object' || Array.isArray(message.payload)) {
    return reject(currentState, 'Invalid message payload');
  }
  if (!Number.isSafeInteger(message.revision) || message.revision < 0) {
    return reject(currentState, 'Invalid message revision');
  }
  if (!Number.isFinite(message.emittedAt) || message.emittedAt <= 0) {
    return reject(currentState, 'Invalid message timestamp');
  }

  const payloadRevision = (message.payload as any).stateRevision;
  if (payloadRevision !== undefined && payloadRevision !== message.revision) {
    return reject(currentState, 'Payload revision contradicts message envelope');
  }

  const currentRevision = currentRevisionOf(currentState);
  const rawCurrentUpdatedAt = currentState?.updatedAt;
  const currentUpdatedAt = Number.isFinite(rawCurrentUpdatedAt) && Number(rawCurrentUpdatedAt) > 0
    ? Number(rawCurrentUpdatedAt)
    : 0;

  if (message.revision <= currentRevision) {
    return reject(
      currentState,
      `Out of order state message rejected (incoming rev ${message.revision} <= current rev ${currentRevision})`
    );
  }

  if (message.emittedAt < currentUpdatedAt) {
    return reject(
      currentState,
      `Stale timestamp message rejected (incoming ts ${message.emittedAt} < current ts ${currentUpdatedAt})`
    );
  }

  const updatedState: T = {
    ...message.payload,
    stateRevision: message.revision,
    updatedAt: message.emittedAt
  };

  return {
    accepted: true,
    newRevision: message.revision,
    updatedState
  };
}
