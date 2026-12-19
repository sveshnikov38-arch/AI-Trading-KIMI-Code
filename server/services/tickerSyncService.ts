import { fetchWeexTickersDirect } from './directExchangeFetchers.ts';

export interface TickerSyncContext {
  getCcxtExchanges: () => Record<string, any>;
  getRestBlockedExchanges: () => Set<string>;
  getGlobalCcxtTickers: () => Record<string, Record<string, any>>;
  getWsTickers: () => { WEEX?: Record<string, any>; Weex?: Record<string, any> };
  getApiHealth: () => Record<string, { latency: number; status: 'online' | 'degraded' | 'offline'; lastCheck: number; lastSuccessfulSyncAt?: number }>;
  safeRedisSet?: (key: string, val: string, mode?: string, duration?: number) => void;
  updateSignalsCache: () => void;
  updateTrueOHLCV: () => void;
  emitPriceUpdate: () => void;
  captureException?: (err: any, context?: any) => void;
  isFetching: () => boolean;
  setIsFetching: (val: boolean) => void;
  isInitialOhlcvFetched: () => boolean;
  setInitialOhlcvFetched: (val: boolean) => void;
  fetchWeexTickersDirect?: () => Promise<Record<string, any>>;
}

/**
 * Формирование прямой веб-ссылки на торговую пару биржи
 */
export function getExchangeLink(exchange: string, symbol: string): string {
  const normEx = (exchange || '').toLowerCase();
  const base = (symbol || '').split(/[\/:-]/)[0].toUpperCase();
  const quote = (symbol || '').split(/[\/:-]/)[1]?.toUpperCase() || 'USDT';
  const clean = `${base}${quote}`;
  
  if (normEx.includes('weex')) {
    let weexBase = base;
    if (['PEPE', 'BONK', 'SHIB', 'FLOKI'].includes(base)) {
      weexBase = `1000${base}`;
    }
    return `https://www.weex.com/trade/${weexBase}_USDT`;
  }
  return `https://www.tradingview.com/symbols/${clean}/`;
}

/**
 * Генерация карты символов для бирж (WEEX-only)
 */
export function buildExchangeSymbolsMap(pairs: string[]): Record<string, Record<string, string>> {
  const map: Record<string, Record<string, string>> = {
    weex: {}
  };

  for (const pair of pairs) {
    map.weex[pair] = pair.replace('/', '_');
  }

  return map;
}

/**
 * Получение торгового совета по сигналу
 */
export function getTradingAdvice(signal: string, type: string): string {
  const isShort = signal.includes('SELL');
  
  if (isShort) {
    if (type.includes('Парабола') || type.includes('Squeeze ВНИЗ')) {
      return "📉 <b>Совет по SHORT (заработок на падении):</b>\nЦена сильно перегрета. Ожидается обвал к VWAP. Входите частями, стоп за локальный хай. Цель: 1-2% профита.";
    }
    if (type.includes('Stop Hunt')) {
      return "📉 <b>Совет по SHORT:</b>\nЭто ложный пробой. Крупный игрок собрал ликвидность и готов толкать цену вниз. Идеально для быстрого шорта.";
    }
    return "📉 <b>Совет по SHORT:</b>\nТренд сменился на медвежий. Ищите точку входа после небольшого отскока вверх. Не забывайте про стоп-лосс!";
  } else {
    if (type.includes('Пролив') || type.includes('Oversold')) {
      return "📈 <b>Совет по LONG (покупка):</b>\nПаническая распродажа завершена. Хорошая точка для подбора на отскок. Первый тейк на 0.5% - 1%.";
    }
    return "📈 <b>Совет по LONG:</b>\nСильный импульс. Если BTC стабилен, монета может пойти выше. Входите при подтверждении объемов.";
  }
}

/**
 * Основной процесс синхронизации котировок с бирж (REST API)
 */
export async function syncGlobalTickers(ctx: TickerSyncContext, forceFullScan = false): Promise<void> {
  if (process.env.OFFLINE_MODE === '1' || process.env.TEST_MODE === '1') {
    return;
  }
  if (ctx.isFetching()) return;
  ctx.setIsFetching(true);

  try {
    const ccxtExchanges = ctx.getCcxtExchanges();
    const restBlockedExchanges = ctx.getRestBlockedExchanges();
    const GLOBAL_CCXT_TICKERS = ctx.getGlobalCcxtTickers();
    const wsTickers = ctx.getWsTickers();
    const apiHealth = ctx.getApiHealth();

    // Работаем исключительно с биржей WEEX для сканирования и генерации торговых сигналов
    const exchanges = ['weex'].filter(ex => !restBlockedExchanges.has(ex.toLowerCase())); 

    console.log(`[SCANNER] Starting syncGlobalTickers. Mode: WEEX EXCLUSIVE. Running for: ${exchanges.join(', ')}`);

    for (let i = 0; i < exchanges.length; i += 2) {
      const chunk = exchanges.slice(i, i + 2);
      await Promise.all(chunk.map(async (exName) => {
        try {
          const ex = ccxtExchanges[exName];
          if (!ex) return;
          const startTime = Date.now();
          
          ex.options = ex.options || {};
          ex.options['defaultType'] = 'swap';
          
          let _tickers: any = {};
          let receivedLiveTickers = false;
          let usedCachedTickers = false;
          try {
            const fetchTimeout = 12000;
            let success = false;
            let attempt = 0;
            const maxAttempts = 2;
            
            while (!success && attempt < maxAttempts) {
              let timerId: NodeJS.Timeout | null = null;
              try {
                const timeoutPromise = new Promise((_, reject) => {
                  timerId = setTimeout(() => reject(new Error('timeout')), fetchTimeout);
                });
                const fetchPromise = (ctx.fetchWeexTickersDirect || fetchWeexTickersDirect)();
                _tickers = await Promise.race([
                  fetchPromise,
                  timeoutPromise
                ]);
                receivedLiveTickers = Object.keys(_tickers || {}).length > 0;
                success = true;
              } catch (innerErr: any) {
                attempt++;
                // Resilient recovery for WEEX: if we have cached tickers, seamlessly use them
                const fallback = (globalThis as any).WEEX_CACHED_TICKERS || GLOBAL_CCXT_TICKERS[exName];
                if (fallback && Object.keys(fallback).length > 0) {
                  _tickers = fallback;
                  usedCachedTickers = true;
                  receivedLiveTickers = false;
                  success = true;
                  break;
                }
                if (attempt >= maxAttempts) {
                  throw innerErr;
                }
                console.warn(`[SCANNER] Soft retry ${attempt}/${maxAttempts} for ${exName} tickers fetch due to: ${innerErr.message || innerErr}`);
                await new Promise(resolve => setTimeout(resolve, 800));
              } finally {
                if (timerId) clearTimeout(timerId);
              }
            }
          } catch (err: any) {
            const errMsg = err.message || err.toString();
            const isGeoBlocked = errMsg.includes('403') || errMsg.includes('451') || errMsg.includes('Forbidden') || errMsg.includes('DDoS') || errMsg.includes('restricted location') || errMsg.includes('Eligibility');
            const isTimeoutOrNetwork = errMsg.includes('timed out') || errMsg.includes('timeout') || errMsg.includes('ETIMEDOUT') || errMsg.includes('ENOTFOUND') || errMsg.includes('ECONNREFUSED') || errMsg.includes('NetworkError');

            const fallback = (globalThis as any).WEEX_CACHED_TICKERS || GLOBAL_CCXT_TICKERS[exName];
            if (fallback && Object.keys(fallback).length > 0) {
              _tickers = fallback;
              usedCachedTickers = true;
              receivedLiveTickers = false;
              apiHealth[exName] = {
                latency: 120,
                status: 'degraded',
                lastCheck: Date.now(),
                lastSuccessfulSyncAt: apiHealth[exName]?.lastSuccessfulSyncAt
              };
            } else {
              if (isGeoBlocked || isTimeoutOrNetwork) {
                console.warn(`[SCANNER] WEEX REST API returned error (${errMsg}). Retrying on next interval.`);
              } else {
                console.error(`[ERROR] Fetching tickers for ${exName}:`, errMsg);
              }
              apiHealth[exName] = {
                latency: 0,
                status: 'offline',
                lastCheck: Date.now(),
                lastSuccessfulSyncAt: apiHealth[exName]?.lastSuccessfulSyncAt
              };
              if (ctx.captureException && !isGeoBlocked && !isTimeoutOrNetwork) {
                ctx.captureException(err, { extra: { exchange: exName } });
              }
            }
          }
          
          let tickers = _tickers || {};
          if (Object.keys(tickers).length === 0) {
            if (GLOBAL_CCXT_TICKERS[exName] && Object.keys(GLOBAL_CCXT_TICKERS[exName]).length > 0) {
              tickers = GLOBAL_CCXT_TICKERS[exName];
              usedCachedTickers = true;
              receivedLiveTickers = false;
            } else if (exName === 'weex' && (globalThis as any).WEEX_CACHED_TICKERS && Object.keys((globalThis as any).WEEX_CACHED_TICKERS).length > 0) {
              tickers = (globalThis as any).WEEX_CACHED_TICKERS;
              usedCachedTickers = true;
              receivedLiveTickers = false;
            }
          }
          if (exName === 'weex') {
            const scaledTickers: Record<string, any> = {};
            for (const sym of Object.keys(tickers)) {
              const t = tickers[sym];
              if (t && t.percentage !== undefined && !t._pctScaled) {
                scaledTickers[sym] = {
                  ...t,
                  percentage: t.percentage * 100,
                  _pctScaled: true,
                };
              } else {
                scaledTickers[sym] = t;
              }
            }
            tickers = scaledTickers;
          }
          const count = Object.keys(tickers).length;
          if (count > 0) {
            GLOBAL_CCXT_TICKERS[exName] = tickers;
            if (ctx.safeRedisSet) {
              ctx.safeRedisSet(`tickers:${exName}`, JSON.stringify(tickers), 'EX', 120);
            }
            console.log(`[SCANNER] ${exName}: successfully fetched ${count} tickers in ${Date.now() - startTime}ms`);
            
            if (exName === 'weex' && wsTickers && (wsTickers.Weex || (wsTickers as any).WEEX)) {
              for (const [pair, t] of Object.entries<any>(tickers)) {
                const cleanSym = pair.replace(/[\/:]/g, '').toUpperCase();
                const lastVal = t.last || 0;
                const tickerObj = {
                  exchange: 'WEEX',
                  pair,
                  bid: t.bid || lastVal || 0,
                  bidQty: t.bidVolume || 0,
                  ask: t.ask || lastVal || 0,
                  askQty: t.askVolume || 0,
                  url: getExchangeLink('weex', pair),
                  timestamp: t.timestamp || Date.now(),
                  last: lastVal
                };
                if (wsTickers.Weex) {
                  wsTickers.Weex[pair] = tickerObj as any;
                  wsTickers.Weex[cleanSym] = tickerObj as any;
                }
                if ((wsTickers as any).WEEX) {
                  (wsTickers as any).WEEX[pair] = tickerObj as any;
                  (wsTickers as any).WEEX[cleanSym] = tickerObj as any;
                }
              }
            }
          }
          
          const liveCount = receivedLiveTickers && !usedCachedTickers ? Object.keys(_tickers || {}).length : 0;
          const prevSyncAt = apiHealth[exName]?.lastSuccessfulSyncAt;
          const latency = Date.now() - startTime;
          apiHealth[exName] = {
            latency,
            status: count > 0
              ? (usedCachedTickers || latency > 2000 ? 'degraded' : 'online')
              : 'offline',
            lastCheck: Date.now(),
            // Cached data may keep the UI readable, but it must never refresh
            // the freshness lineage used by the entry gate.
            lastSuccessfulSyncAt: liveCount > 0 ? Date.now() : prevSyncAt
          };
        } catch (e) {
          console.error(`[ERROR] Critical error in ${exName} fetch:`, e);
          const prevSyncAt = apiHealth[exName]?.lastSuccessfulSyncAt;
          apiHealth[exName] = { latency: 0, status: 'offline', lastCheck: Date.now(), lastSuccessfulSyncAt: prevSyncAt };
        }
      }));
    }

    ctx.updateSignalsCache();
    ctx.emitPriceUpdate();

    if (!ctx.isInitialOhlcvFetched()) {
      ctx.setInitialOhlcvFetched(true);
      ctx.updateTrueOHLCV();
    }
  } finally {
    ctx.setIsFetching(false);
  }
}
