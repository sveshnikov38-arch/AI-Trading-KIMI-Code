/**
 * Нормализует авторитетный серверный snapshot сделок.
 * Локальный кэш используется только для сравнения изменений и никогда не
 * дополняет, не закрывает и не сохраняет записи, отсутствующие на сервере.
 */
const SYNC_COMPARISON_FIELDS = [
  'id', 'status', 'pnl', 'pnlPercent', 'realizedPnl', 'amount', 'currentPrice',
  'closeTime', 'closedAt', 'closePrice', 'exitPrice', 'closeReason', 'closedByGapReplay'
] as const;

/** Обнаруживает также удаление устаревших полей, а не только смену id/status/PnL. */
export function hasTradeSyncChanges(previous: any[], next: any[]): boolean {
  if (previous.length !== next.length) return true;
  return next.some((trade, index) => {
    const prev = previous[index];
    return !prev || SYNC_COMPARISON_FIELDS.some(field => prev[field] !== trade[field]);
  });
}

export function mergeTradesById(_existing: any[], incoming: any[]): any[] {
  if (!Array.isArray(incoming) || incoming.length === 0) return [];

  // Имя функции сохранено для совместимости вызовов, но это не merge двух
  // источников: единственным содержимым результата является server snapshot.
  const byId = new Map<string, any>();
  for (const trade of incoming) {
    if (!trade || !trade.id) continue;
    const { decisionTrace, gateDiagnostics, correlationContext, ...leanServerTrade } = trade;
    byId.set(trade.id, { ...leanServerTrade });
  }

  const activeRank = (trade: any): number => {
    const status = String(trade?.status || '').toUpperCase();
    return ['OPEN', 'OPEN_UNKNOWN', 'PENDING_OPEN'].includes(status) ? 0 : 1;
  };

  return Array.from(byId.values()).sort((a, b) => {
    const rankDifference = activeRank(a) - activeRank(b);
    if (rankDifference !== 0) return rankDifference;
    const timeA = a.closeTime || a.openTime || 0;
    const timeB = b.closeTime || b.openTime || 0;
    return timeB - timeA;
  });
}
