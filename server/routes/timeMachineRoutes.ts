/**
 * @file timeMachineRoutes.ts
 * API маршруты для сервиса «Машина времени», бэктестинга и ретроспективного проигрывания сделок.
 */

import express, { Request, Response, Router } from 'express';
import { runTimeMachineBatch, simulateTradeAlternatives, type TimeMachineBatchSummary } from '../services/timeMachineService.ts';
import { fetchGapCandles } from '../services/gapCandleFetcher.ts';

export interface TimeMachineRouterContext {
  getVirtualTrades: () => any[];
  getGlobalTrueOhlcv: () => Record<string, any>;
  getGlobalRawOHLCV?: () => Record<string, any>;
  getCcxtExchanges?: () => Record<string, any>;
  getGlobalSettings?: () => any;
}

function getCandlesForSymbol(rawMap: Record<string, any>, symbol: string): Array<[number, number, number, number, number, number]> {
  if (!rawMap || typeof rawMap !== 'object') return [];
  const cleanSym = (symbol || '').split(':')[0].replace(/[\/:]/g, '').toUpperCase();
  const entry = rawMap[cleanSym] || rawMap[symbol];
  if (Array.isArray(entry)) return entry;
  if (entry && typeof entry === 'object') {
    for (const tf of ['1m', '5m', '15m']) {
      if (Array.isArray(entry[tf]) && entry[tf].length > 0) return entry[tf];
    }
  }
  return [];
}

function buildCandlesMap(rawMap: Record<string, any>): Record<string, Array<[number, number, number, number, number, number]>> {
  const result: Record<string, any[]> = {};
  if (!rawMap || typeof rawMap !== 'object') return result;
  for (const [key, val] of Object.entries(rawMap)) {
    if (Array.isArray(val)) {
      result[key] = val;
    } else if (val && typeof val === 'object') {
      const tfCandles = (val as any)['1m'] || (val as any)['5m'] || (val as any)['15m'];
      if (Array.isArray(tfCandles)) {
        result[key] = tfCandles;
      }
    }
  }
  return result;
}

function hasCandlesForTradeWindow(candles: any[], trade: any): boolean {
  if (!Array.isArray(candles) || candles.length === 0) return false;
  if (typeof trade?.openTime !== 'number' || typeof trade?.closeTime !== 'number') return true;
  return candles.some((c: any) => typeof c?.[0] === 'number' && c[0] >= trade.openTime - 15 * 60000 && c[0] <= trade.closeTime + 15 * 60000);
}

export function createTimeMachineRouter(ctx: TimeMachineRouterContext): Router {
  const router = express.Router();
  let cachedSummary: TimeMachineBatchSummary | null = null;
  let cachedAnalysesSample: any[] = [];
  let lastSimulatedTime = 0;
  const historicalTradeCandlesCache = new Map<string, Array<[number, number, number, number, number, number]>>();
  const historicalMissCache = new Map<string, number>();

  async function resolveCandlesForTrade(trade: any, rawMap: Record<string, any>): Promise<Array<[number, number, number, number, number, number]>> {
    const cleanSym = (trade?.symbol || '').split(':')[0].replace(/[\/:]/g, '').toUpperCase();
    const cached = trade?.id ? historicalTradeCandlesCache.get(trade.id) : undefined;
    if (cached && cached.length > 0) return cached;

    const inMemory = getCandlesForSymbol(rawMap, trade?.symbol || cleanSym);
    if (hasCandlesForTradeWindow(inMemory, trade)) return inMemory;

    if (trade?.id) {
      const missedAt = historicalMissCache.get(trade.id);
      if (missedAt && Date.now() - missedAt < 5 * 60 * 1000) {
        return inMemory;
      }
    }

    const weexClient = ctx.getCcxtExchanges ? ctx.getCcxtExchanges()?.['weex'] : null;
    if (
      weexClient &&
      typeof trade?.openTime === 'number' &&
      typeof trade?.closeTime === 'number' &&
      trade.closeTime >= trade.openTime &&
      trade.closeTime - trade.openTime <= 48 * 60 * 60 * 1000
    ) {
      try {
        const res = await fetchGapCandles(weexClient, trade.symbol, trade.openTime - 5 * 60000, trade.closeTime + 5 * 60000);
        if (res.ok && Array.isArray(res.candles) && res.candles.length > 0) {
          const typed = res.candles as Array<[number, number, number, number, number, number]>;
          if (trade.id) {
            if (historicalTradeCandlesCache.size > 200) {
              const firstKey = historicalTradeCandlesCache.keys().next().value;
              if (firstKey) historicalTradeCandlesCache.delete(firstKey);
            }
            historicalTradeCandlesCache.set(trade.id, typed);
          }
          return typed;
        } else if (trade.id) {
          historicalMissCache.set(trade.id, Date.now());
        }
      } catch {
        if (trade.id) historicalMissCache.set(trade.id, Date.now());
      }
    }
    return inMemory;
  }

  // GET /api/time-machine/summary
  router.get('/time-machine/summary', async (req: Request, res: Response) => {
    try {
      const now = Date.now();
      const trades = ctx.getVirtualTrades();
      const rawMap = ctx.getGlobalRawOHLCV ? ctx.getGlobalRawOHLCV() : {};

      // Кэшируем вычисления на 30 секунд для предотвращения нагрузки на процессор
      if (cachedSummary && now - lastSimulatedTime < 30000) {
        return res.json({
          success: true,
          data: cachedSummary,
          analysesSample: cachedAnalysesSample,
          cached: true
        });
      }

      const ohlcvMap = buildCandlesMap(rawMap);
      const closedRecent = (trades || [])
        .filter((t: any) => t && t.status === 'CLOSED')
        .sort((a: any, b: any) => (b.closeTime || 0) - (a.closeTime || 0));

      // Подгружаем исторические свечи WEEX для свежих закрытых сделок, не попавших в RAM-окно (ограничение до 3 попыток и бюджета 2500ms)
      const candidatesForFetch: any[] = [];
      for (const trade of closedRecent) {
        if (candidatesForFetch.length >= 3) break;
        const cleanSym = (trade.symbol || '').split(':')[0].replace(/[\/:]/g, '').toUpperCase();
        const existing = ohlcvMap[cleanSym] || [];
        if (
          !hasCandlesForTradeWindow(existing, trade) &&
          typeof trade?.openTime === 'number' &&
          typeof trade?.closeTime === 'number' &&
          trade.closeTime - trade.openTime <= 48 * 60 * 60 * 1000 &&
          (!trade?.id || !historicalMissCache.has(trade.id) || now - (historicalMissCache.get(trade.id) || 0) >= 5 * 60 * 1000)
        ) {
          candidatesForFetch.push(trade);
        }
      }

      if (candidatesForFetch.length > 0) {
        const hydrationWork = Promise.allSettled(
          candidatesForFetch.map(async (trade) => {
            const fetched = await resolveCandlesForTrade(trade, rawMap);
            if (fetched.length > 0) {
              const cleanSym = (trade.symbol || '').split(':')[0].replace(/[\/:]/g, '').toUpperCase();
              const existing = ohlcvMap[cleanSym] || [];
              ohlcvMap[cleanSym] = [...existing, ...fetched].sort((a, b) => a[0] - b[0]);
            }
          })
        );
        await Promise.race([
          hydrationWork,
          new Promise<void>((resolve) => setTimeout(resolve, 2500))
        ]);
      }

      const { analyses, summary } = runTimeMachineBatch(trades, ohlcvMap);
      const sortedSample = [...analyses]
        .filter((a) => !a.skipped)
        .sort((a, b) => (b.closeTime || 0) - (a.closeTime || 0))
        .slice(0, 20);
      cachedSummary = summary;
      cachedAnalysesSample = sortedSample.length > 0 ? sortedSample : analyses.slice(0, 20);
      lastSimulatedTime = now;

      res.json({
        success: true,
        data: summary,
        analysesSample: cachedAnalysesSample,
        cached: false
      });
    } catch (err: any) {
      console.error('[TIME_MACHINE_API_ERROR]', err?.message || err);
      res.status(500).json({ success: false, error: err?.message || 'Failed to run Time Machine summary' });
    }
  });

  // GET /api/time-machine/trade/:id
  router.get('/time-machine/trade/:id', async (req: Request, res: Response) => {
    try {
      const tradeId = req.params.id;
      const trades = ctx.getVirtualTrades();
      const targetTrade = trades.find(t => t.id === tradeId);

      if (!targetTrade) {
        return res.status(404).json({ success: false, error: `Trade ${tradeId} not found` });
      }

      const rawMap = ctx.getGlobalRawOHLCV ? ctx.getGlobalRawOHLCV() : {};
      const candles = await resolveCandlesForTrade(targetTrade, rawMap);

      const analysis = simulateTradeAlternatives(targetTrade, candles);

      res.json({
        success: true,
        data: analysis
      });
    } catch (err: any) {
      console.error('[TIME_MACHINE_TRADE_ERROR]', err?.message || err);
      res.status(500).json({ success: false, error: err?.message || 'Failed to simulate trade' });
    }
  });

  return router;
}
