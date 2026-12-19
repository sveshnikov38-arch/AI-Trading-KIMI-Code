import { describe, expect, it, vi } from 'vitest';
import { RestoredBackgroundStartupGate } from './restoredBackgroundStartupGate.ts';

describe('RestoredBackgroundStartupGate', () => {
  it('does not start background work before the complete durable restore', async () => {
    let finishRestore!: () => void;
    const restore = new Promise<void>((resolve) => { finishRestore = resolve; });
    const start = vi.fn();
    const gate = new RestoredBackgroundStartupGate();

    const starting = gate.startAfterRestore(restore, start);
    await Promise.resolve();
    expect(start).not.toHaveBeenCalled();

    finishRestore();
    await expect(starting).resolves.toBe(true);
    expect(start).toHaveBeenCalledTimes(1);
    expect(gate.hasStarted()).toBe(true);
  });

  it('fails closed and propagates restore errors without starting background work', async () => {
    const start = vi.fn();
    const gate = new RestoredBackgroundStartupGate();

    await expect(gate.startAfterRestore(
      Promise.reject(new Error('restore failed')),
      start
    )).rejects.toThrow('restore failed');
    expect(start).not.toHaveBeenCalled();
    expect(gate.hasStarted()).toBe(false);
  });

  it('starts the suite only once even for concurrent callers', async () => {
    let releaseStart!: () => void;
    const start = vi.fn(() => new Promise<void>((resolve) => { releaseStart = resolve; }));
    const gate = new RestoredBackgroundStartupGate();
    const restore = Promise.resolve();

    const first = gate.startAfterRestore(restore, start);
    const second = gate.startAfterRestore(restore, start);
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    releaseStart();

    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(false);
    expect(start).toHaveBeenCalledTimes(1);
  });
});
