import { describe, it, expect } from 'vitest';
import { processIncomingStateMessage, type StateMessage } from './stateSync.ts';

describe('StateSync - Versioned IPC & State Conflict Resolution', () => {
  it('accepts strictly higher revision messages', () => {
    const currentState = { stateRevision: 5, updatedAt: 1000, trades: [] };
    const msg: StateMessage<any> = {
      type: 'STATE_UPDATE',
      entity: 'trades',
      revision: 6,
      emittedAt: 1005,
      sender: 'worker_1',
      payload: { trades: [{ id: 'trade_101' }] }
    };

    const res = processIncomingStateMessage(currentState, msg);
    expect(res.accepted).toBe(true);
    expect(res.newRevision).toBe(6);
    expect(res.updatedState?.trades.length).toBe(1);
  });

  it('rejects stale or lower revision messages', () => {
    const currentState = { stateRevision: 10, updatedAt: 2000, trades: [] };
    const staleMsg: StateMessage<any> = {
      type: 'STATE_UPDATE',
      entity: 'trades',
      revision: 9, // Stale
      emittedAt: 1900,
      sender: 'worker_2',
      payload: { trades: [] }
    };

    const res = processIncomingStateMessage(currentState, staleMsg);
    expect(res.accepted).toBe(false);
    expect(res.newRevision).toBe(10);
    expect(res.reason).toContain('Out of order');
  });
});


describe('StateSync - malformed, reset and metadata conflict guards', () => {
  const currentState = {
    stateRevision: 10,
    updatedAt: 2000,
    virtualTrades: [{ id: 'current_trade' }],
    aiKnowledgeBase: [{ id: 'current_rule' }]
  };

  const validMessage = (): StateMessage<any> => ({
    type: 'STATE_UPDATE',
    entity: 'mainState',
    revision: 11,
    emittedAt: 2100,
    sender: 'MAIN_THREAD',
    payload: {
      virtualTrades: [{ id: 'incoming_trade' }],
      aiKnowledgeBase: [{ id: 'incoming_rule' }]
    }
  });

  it('rejects stale STATE_RESET without bypassing monotonic guards', () => {
    const result = processIncomingStateMessage(currentState, {
      ...validMessage(),
      type: 'STATE_RESET',
      revision: 10,
      emittedAt: 2200
    });

    expect(result.accepted).toBe(false);
    expect(result.reason).toContain('Out of order');
    expect(result.updatedState).toBeUndefined();
  });

  it('rejects a payload revision that contradicts its envelope', () => {
    const result = processIncomingStateMessage(currentState, {
      ...validMessage(),
      payload: { ...validMessage().payload, stateRevision: 12 }
    });

    expect(result.accepted).toBe(false);
    expect(result.reason).toContain('contradicts');
  });

  it.each([
    { name: 'fractional revision', mutate: (msg: any) => { msg.revision = 11.5; }, reason: 'Invalid message revision' },
    { name: 'negative revision', mutate: (msg: any) => { msg.revision = -1; }, reason: 'Invalid message revision' },
    { name: 'invalid timestamp', mutate: (msg: any) => { msg.emittedAt = Number.NaN; }, reason: 'Invalid message timestamp' },
    { name: 'array payload', mutate: (msg: any) => { msg.payload = []; }, reason: 'Invalid message payload' },
    { name: 'missing sender', mutate: (msg: any) => { msg.sender = ''; }, reason: 'Invalid message sender' }
  ])('rejects $name', ({ mutate, reason }) => {
    const message = validMessage();
    mutate(message);
    const result = processIncomingStateMessage(currentState, message);
    expect(result.accepted).toBe(false);
    expect(result.reason).toBe(reason);
  });

  it('rejects a newer revision carrying an older timestamp', () => {
    const result = processIncomingStateMessage(currentState, {
      ...validMessage(),
      emittedAt: 1999
    });

    expect(result.accepted).toBe(false);
    expect(result.reason).toContain('Stale timestamp');
  });

  it('applies an accepted main-state snapshot atomically with canonical metadata', () => {
    const result = processIncomingStateMessage(currentState, validMessage());

    expect(result.accepted).toBe(true);
    expect(result.updatedState).toMatchObject({
      stateRevision: 11,
      updatedAt: 2100,
      virtualTrades: [{ id: 'incoming_trade' }],
      aiKnowledgeBase: [{ id: 'incoming_rule' }]
    });
    expect(currentState.virtualTrades).toEqual([{ id: 'current_trade' }]);
  });
});
