import { describe, it, expect } from 'vitest';
import { hasTradeSyncChanges, mergeTradesById } from './mergeTrades.ts';

describe('mergeTradesById', () => {
  it('(а) сделка из кеша, которой нет на сервере, удаляется', () => {
    const cachedTrades = [
      { id: 'ghost-1', symbol: 'BTC/USDT', status: 'CLOSED', pnl: 10, closeTime: 1000 },
      { id: 'valid-1', symbol: 'ETH/USDT', status: 'CLOSED', pnl: 20, closeTime: 2000 }
    ];
    const serverTrades = [
      { id: 'valid-1', symbol: 'ETH/USDT', status: 'CLOSED', pnl: 25, closeTime: 2000 }
    ];

    const result = mergeTradesById(cachedTrades, serverTrades);
    expect(result.length).toBe(1);
    expect(result[0].id).toBe('valid-1');
    expect(result.find(t => t.id === 'ghost-1')).toBeUndefined();
  });

  it('(б) пустой или malformed server snapshot не оставляет локальных фантомных сделок', () => {
    const cachedTrades = [
      { id: 'trade-1', symbol: 'BTC/USDT', status: 'OPEN', openTime: 1000 }
    ];

    expect(mergeTradesById(cachedTrades, [])).toEqual([]);
    expect(mergeTradesById(cachedTrades, null as any)).toEqual([]);
  });

  it('(в) сделка есть на сервере: поля обновляются, порядок «OPEN сверху, затем по времени убывания»', () => {
    const cachedTrades = [
      { id: 'trade-1', symbol: 'BTC/USDT', status: 'CLOSED', pnl: 10, closeTime: 1000 }
    ];
    const serverTrades = [
      { id: 'trade-1', symbol: 'BTC/USDT', status: 'CLOSED', pnl: 50, closeTime: 1000 },
      { id: 'trade-2', symbol: 'SOL/USDT', status: 'CLOSED', pnl: 30, closeTime: 3000 },
      { id: 'trade-3', symbol: 'ETH/USDT', status: 'OPEN', openTime: 2000 }
    ];

    const result = mergeTradesById(cachedTrades, serverTrades);
    expect(result.length).toBe(3);
    // trade-1 обновлен полем pnl: 50
    expect(result.find(t => t.id === 'trade-1')?.pnl).toBe(50);
    // OPEN сделка должна быть первой
    expect(result[0].id).toBe('trade-3');
    expect(result[0].status).toBe('OPEN');
    // Затем CLOSED по времени убывания: trade-2 (3000) перед trade-1 (1000)
    expect(result[1].id).toBe('trade-2');
    expect(result[2].id).toBe('trade-1');
  });

  it('(г) OPEN в кеше, на сервере CLOSED: итоговый статус CLOSED', () => {
    const cachedTrades = [
      { id: 'trade-1', symbol: 'BTC/USDT', status: 'OPEN', openTime: 1000 }
    ];
    const serverTrades = [
      { id: 'trade-1', symbol: 'BTC/USDT', status: 'CLOSED', pnl: -5, openTime: 1000, closeTime: 2000 }
    ];

    const result = mergeTradesById(cachedTrades, serverTrades);
    expect(result.length).toBe(1);
    expect(result[0].id).toBe('trade-1');
    expect(result[0].status).toBe('CLOSED');
    expect(result[0].pnl).toBe(-5);
  });

  it('(д) серверный OPEN очищает фиктивное закрытие из устаревшего кэша', () => {
    const cachedTrades = [{
      id: 'trade-open', symbol: 'HYPE/USDT:USDT', status: 'CLOSED',
      openTime: 1000, entryPrice: 58.752, closeTime: 9999, closePrice: 0,
      pnl: 0, pnlPercent: 0, closeReason: 'STALE_BROWSER_CACHE'
    }];
    const serverTrades = [{
      id: 'trade-open', symbol: 'HYPE/USDT:USDT', status: 'OPEN',
      openTime: 1000, entryPrice: 58.752, currentPrice: 58.714
    }];

    const result = mergeTradesById(cachedTrades, serverTrades);
    expect(result).toHaveLength(1);
    expect(result[0].status).toBe('OPEN');
    expect(result[0].currentPrice).toBe(58.714);
    expect(result[0].closeTime).toBeUndefined();
    expect(result[0].closePrice).toBeUndefined();
    expect(result[0].closeReason).toBeUndefined();
    expect(result[0].pnl).toBeUndefined();
    expect(result[0].pnlPercent).toBeUndefined();
  });

  it('(е) активный OPEN с частичным реализованным PnL сохраняет серверные финансовые поля', () => {
    const cachedTrades = [{
      id: 'trade-partial', status: 'CLOSED', closeTime: 9999, pnl: 0
    }];
    const serverTrades = [{
      id: 'trade-partial', status: 'OPEN', openTime: 1000,
      pnl: 1.25, pnlPercent: 2.5, realizedPnl: 1.25
    }];

    const result = mergeTradesById(cachedTrades, serverTrades);
    expect(result[0].status).toBe('OPEN');
    expect(result[0].closeTime).toBeUndefined();
    expect(result[0].pnl).toBe(1.25);
    expect(result[0].pnlPercent).toBe(2.5);
    expect(result[0].realizedPnl).toBe(1.25);
  });

  it('(ж) уже открытый кэш очищается от closeTime, а sync-детектор замечает только это изменение', () => {
    const cachedTrades = [{
      id: 'trade-open-cached', symbol: 'HYPE/USDT:USDT', status: 'OPEN',
      openTime: 1000, entryPrice: 58.752, closeTime: 9999, closePrice: 0,
      pnl: 0, pnlPercent: 0
    }];
    const serverTrades = [{
      id: 'trade-open-cached', symbol: 'HYPE/USDT:USDT', status: 'OPEN',
      openTime: 1000, entryPrice: 58.752, pnl: 0, pnlPercent: 0
    }];

    const result = mergeTradesById(cachedTrades, serverTrades);
    expect(result[0].status).toBe('OPEN');
    expect(result[0].closeTime).toBeUndefined();
    expect(result[0].closePrice).toBeUndefined();
    expect(hasTradeSyncChanges(cachedTrades, result)).toBe(true);

    const secondPass = mergeTradesById(result, serverTrades);
    expect(hasTradeSyncChanges(result, secondPass)).toBe(false);
  });

  it('(з) не наследует отсутствующие в snapshot локальные поля и сохраняет PENDING_OPEN активным', () => {
    const result = mergeTradesById(
      [{ id: 'trade-pending', status: 'OPEN', stopLoss: 90, staleLocalOnly: true }],
      [{ id: 'trade-pending', status: 'PENDING_OPEN', openTime: 1000 }]
    );
    expect(result).toEqual([{ id: 'trade-pending', status: 'PENDING_OPEN', openTime: 1000 }]);
    expect(result[0].staleLocalOnly).toBeUndefined();
  });
});
