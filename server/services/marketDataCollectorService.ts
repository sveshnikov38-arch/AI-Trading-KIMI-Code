import ccxt from 'ccxt';
import { RSI, MACD, BollingerBands, ATR, VWAP, PSAR, ADX } from 'technicalindicators';
import { ensureExchangeMarket } from './marketDataHubService.ts';
import { isTraditionalEquitySymbol } from './marketSignalScanner.ts';
import { normalizeSymbol } from '../quant.ts';
import { formatPricePrecision } from '../utils/pricePrecision.ts';

let isUpdatingTrueOhlcv = false;
let isUpdatingBtcFreshnessFast = false;

export function computeVolumeSpikeRatio(ohlcv15m: any[][]): number {
  if (!Array.isArray(ohlcv15m) || ohlcv15m.length < 6) return 1.0;
  // Исключаем последнюю открытую (незавершённую) 15m свечу — оцениваем только последнюю закрытую свечу
  const closedCandles = ohlcv15m.slice(0, -1);
  const closedVols = closedCandles.map((c) => Number(c?.[5] || 0)).filter((v) => isFinite(v) && v >= 0);
  if (closedVols.length < 5) return 1.0;
  const lastClosedVol = closedVols[closedVols.length - 1] || 0;
  const prevSlice = closedVols.slice(Math.max(0, closedVols.length - 21), closedVols.length - 1);
  const nonZeroPrev = prevSlice.filter((v) => v > 0);
  if (nonZeroPrev.length === 0) return lastClosedVol > 0 ? 1.5 : 1.0;
  const avgVol = nonZeroPrev.reduce((a, b) => a + b, 0) / nonZeroPrev.length;
  if (avgVol <= 0) return 1.0;
  return Number(Math.max(0.1, Math.min(20, lastClosedVol / avgVol)).toFixed(2));
}

export interface StructuralPivotsResult {
  pivotHigh1h?: number;
  pivotLow1h?: number;
  pivotHigh5m?: number;
  pivotLow5m?: number;
}

/**
 * Extracts nearest confirmed 3-bar structural pivots around current price:
 * - For 1h TP targeting: nearest confirmed pivot strictly outside >=1.5% distance (or closest/outermost valid pivot)
 * - For 5m SL invalidation: combines most recent closed 3-bar pivot with recent 4-bar sweep extreme so SL sits beyond sweeps without anchoring to stale outliers
 */
export function extractNearestStructuralPivots(params: {
  highs1h?: number[];
  lows1h?: number[];
  highs5m?: number[];
  lows5m?: number[];
  price: number;
}): StructuralPivotsResult {
  const { highs1h, lows1h, highs5m, lows5m, price } = params;
  const result: StructuralPivotsResult = {};
  if (!Number.isFinite(price) || price <= 0) return result;

  if (Array.isArray(highs1h) && highs1h.length >= 4) {
    const start1h = Math.max(1, highs1h.length - 24);
    const pivotHighs: number[] = [];
    for (let i = highs1h.length - 3; i >= start1h; i--) {
      const h = highs1h[i];
      if (Number.isFinite(h) && h >= highs1h[i - 1] && h >= highs1h[i + 1] && h > price) {
        pivotHighs.push(h);
      }
    }
    if (pivotHighs.length > 0) {
      const meaningful = pivotHighs.filter((h) => h >= price * 1.015);
      const pool = meaningful.length > 0 ? meaningful : pivotHighs;
      result.pivotHigh1h = Math.min(...pool);
    }
  }

  if (Array.isArray(lows1h) && lows1h.length >= 4) {
    const start1h = Math.max(1, lows1h.length - 24);
    const pivotLows: number[] = [];
    for (let i = lows1h.length - 3; i >= start1h; i--) {
      const l = lows1h[i];
      if (Number.isFinite(l) && l <= lows1h[i - 1] && l <= lows1h[i + 1] && l < price) {
        pivotLows.push(l);
      }
    }
    if (pivotLows.length > 0) {
      const meaningful = pivotLows.filter((l) => l <= price * 0.985);
      const pool = meaningful.length > 0 ? meaningful : pivotLows;
      result.pivotLow1h = Math.max(...pool);
    }
  }

  if (Array.isArray(highs5m) && highs5m.length >= 4) {
    const start5m = Math.max(1, highs5m.length - 14);
    let recentPivotHigh: number | undefined;
    for (let i = highs5m.length - 3; i >= start5m; i--) {
      const h = highs5m[i];
      if (Number.isFinite(h) && h >= highs5m[i - 1] && h >= highs5m[i + 1] && h > price) {
        recentPivotHigh = h;
        break;
      }
    }
    const recentSweepHigh = Math.max(...highs5m.slice(-4));
    if (recentPivotHigh !== undefined && Number.isFinite(recentSweepHigh) && recentSweepHigh > price) {
      result.pivotHigh5m = Math.max(recentPivotHigh, recentSweepHigh);
    } else if (recentPivotHigh !== undefined) {
      result.pivotHigh5m = recentPivotHigh;
    } else if (Number.isFinite(recentSweepHigh) && recentSweepHigh > price) {
      result.pivotHigh5m = recentSweepHigh;
    }
  }

  if (Array.isArray(lows5m) && lows5m.length >= 4) {
    const start5m = Math.max(1, lows5m.length - 14);
    let recentPivotLow: number | undefined;
    for (let i = lows5m.length - 3; i >= start5m; i--) {
      const l = lows5m[i];
      if (Number.isFinite(l) && l <= lows5m[i - 1] && l <= lows5m[i + 1] && l < price) {
        recentPivotLow = l;
        break;
      }
    }
    const recentSweepLow = Math.min(...lows5m.slice(-4));
    if (recentPivotLow !== undefined && Number.isFinite(recentSweepLow) && recentSweepLow < price) {
      result.pivotLow5m = Math.min(recentPivotLow, recentSweepLow);
    } else if (recentPivotLow !== undefined) {
      result.pivotLow5m = recentPivotLow;
    } else if (Number.isFinite(recentSweepLow) && recentSweepLow < price) {
      result.pivotLow5m = recentSweepLow;
    }
  }

  return result;
}

export interface MarketDataCollectorContext {
  getGlobalTrueOHLCV: () => Record<string, any>;
  getGlobalRawOHLCV: () => Record<string, any>;
  getGlobalCcxtTickers: () => Record<string, Record<string, any>>;
  getGlobalATR: () => Record<string, number>;
  getGlobalADX: () => Record<string, number>;
  getGlobalDerivatives: () => { fundingRates: any };
  getFundingRates: () => Record<string, number>;
  getOpenInterests: () => Record<string, number>;
  getOrderBookImbalance: () => Record<string, any>;
  getGlobalOrderBookHistory: () => Record<string, any[]>;
  getCacheSignals: () => any;
  getVirtualTrades: () => any[];
  getCcxtExchange: (name: string) => any;
  isMainThread: () => boolean;
  getGlobalSettings?: () => any;
  onIndicatorsUpdated?: (cleanSym: string) => void;
}

export function calculateEMA(data: number[], period: number): number {
  if (!data || data.length === 0) return 0;
  if (data.length === 1) return data[0];
  const k = 2 / (period + 1);
  let ema = data[0];
  for (let i = 1; i < data.length; i++) {
    ema = data[i] * k + ema * (1 - k);
  }
  return ema;
}

export async function updateTrueOHLCV(ctx: MarketDataCollectorContext): Promise<void> {
  if (process.env.OFFLINE_MODE === '1' || process.env.TEST_MODE === '1') {
    return;
  }
  if (isUpdatingTrueOhlcv) {
    return;
  }
  isUpdatingTrueOhlcv = true;
  try {
    const GLOBAL_TRUE_OHLCV = ctx.getGlobalTrueOHLCV();
    const GLOBAL_RAW_OHLCV = ctx.getGlobalRawOHLCV();
    const GLOBAL_CCXT_TICKERS = ctx.getGlobalCcxtTickers();
    const GLOBAL_ATR = ctx.getGlobalATR();
    const GLOBAL_ADX = ctx.getGlobalADX();
    const virtualTrades = ctx.getVirtualTrades();

    const symbolsSet = new Set<string>();
    const symbolToEx: Record<string, string> = {};
      
    const globalSettings = ctx.getGlobalSettings ? ctx.getGlobalSettings() : {};
    const maxScannerCoins = Math.max(45, Math.min(250, Number(globalSettings?.scannerMaxCoins || 120)));
    const activePositionSymbolsOuter = new Set(virtualTrades.filter((t: any) => t.status === 'OPEN').map((t: any) => normalizeSymbol(t.symbol)));

    for (const exName in GLOBAL_CCXT_TICKERS) {
      if (exName !== 'weex') continue; // Only WEEX
      const tickers = GLOBAL_CCXT_TICKERS[exName];
      if (!tickers) continue;

      const volThreshold = 10000;
      const dedupByCleanSym = new Map<string, { symbol: string; ticker: any }>();

      Object.entries(tickers)
        .filter(([sym, t]: [string, any]) => {
           if (!sym.includes('/USDT')) return false;
           const cleanSym = normalizeSymbol(sym);
           if (!cleanSym || isTraditionalEquitySymbol(cleanSym)) return false;

           const qVol = t.quoteVolume ?? t.volume ?? 0;
           if (qVol < volThreshold && cleanSym !== 'BTCUSDT' && cleanSym !== 'ETHUSDT' && !activePositionSymbolsOuter.has(cleanSym)) return false;

           // Always include BTC, ETH and open positions
           if (cleanSym === 'BTCUSDT' || cleanSym === 'ETHUSDT' || activePositionSymbolsOuter.has(cleanSym)) return true;

           // Include candidate gems: change/volatility > 3.0%
           const percent = Math.abs(t.percentage || 0);
           const high = t.high || t.last || 0;
           const low = t.low || t.last || 0;
           const estVolat = low > 0 ? ((high - low) / low * 100) : 0;
           return percent > 3.0 || estVolat > 3.0;
        })
        .forEach(([symbol, t]: [string, any]) => {
           const cleanSym = normalizeSymbol(symbol);
           const existing = dedupByCleanSym.get(cleanSym);
           if (!existing || (!existing.symbol.includes(':') && symbol.includes(':'))) {
             dedupByCleanSym.set(cleanSym, { symbol, ticker: t });
           }
        });

      Array.from(dedupByCleanSym.values())
        .sort((a, b) => {
          const aClean = normalizeSymbol(a.symbol);
          const bClean = normalizeSymbol(b.symbol);
          const aPriority = (aClean === 'BTCUSDT' || aClean === 'ETHUSDT' || activePositionSymbolsOuter.has(aClean)) ? 1 : 0;
          const bPriority = (bClean === 'BTCUSDT' || bClean === 'ETHUSDT' || activePositionSymbolsOuter.has(bClean)) ? 1 : 0;
          if (aPriority !== bPriority) return bPriority - aPriority;
          return ((b.ticker?.quoteVolume ?? b.ticker?.volume ?? 0) - (a.ticker?.quoteVolume ?? a.ticker?.volume ?? 0));
        })
        .slice(0, maxScannerCoins)
        .forEach(({ symbol }) => {
           symbolsSet.add(symbol);
           if (!symbolToEx[symbol]) symbolToEx[symbol] = exName;
        });
    }

    const symbolsToUpdate = Array.from(symbolsSet);
    const cleanSymbolsSet = new Set(symbolsToUpdate.map(s => normalizeSymbol(s)));
    const nowEvict = Date.now();
    const TRUE_OHLCV_TTL_MS = 20 * 60 * 1000;
    const RAW_OHLCV_TTL_MS = 30 * 60 * 1000;

    // TTL eviction instead of dropping non-top symbols immediately (always preserve BTC/ETH & open trades)
    for (const key of Object.keys(GLOBAL_TRUE_OHLCV)) {
      if (key === 'BTCUSDT' || key === 'ETHUSDT' || activePositionSymbolsOuter.has(key) || cleanSymbolsSet.has(key)) continue;
      const updatedAt = Number(GLOBAL_TRUE_OHLCV[key]?.updatedAt || 0);
      if (!updatedAt || (nowEvict - updatedAt) > TRUE_OHLCV_TTL_MS) {
        delete GLOBAL_TRUE_OHLCV[key];
      }
    }
    for (const key of Object.keys(GLOBAL_RAW_OHLCV)) {
      if (key === 'BTCUSDT' || key === 'ETHUSDT' || activePositionSymbolsOuter.has(key) || cleanSymbolsSet.has(key)) continue;
      const rawUpdatedAt = Number(GLOBAL_RAW_OHLCV[key]?._updatedAt || 0);
      if (!rawUpdatedAt || (nowEvict - rawUpdatedAt) > RAW_OHLCV_TTL_MS) {
        delete GLOBAL_RAW_OHLCV[key];
      }
    }

    // Safe throttled fetch wrapper with exponential backoff on errors/rate limits
    const fetchOHLCVSafe = async (exchange: any, fSymbol: string, timeframe: string, limit: number, isPriority = false, maxRetries = 3): Promise<any[]> => {
      // Ensure market is known to avoid CCXT ever calling loadMarkets() over the network
      ensureExchangeMarket(exchange, fSymbol);
      let attempt = 0;
      while (attempt < maxRetries) {
        try {
          // Tuned pacing per call; preserves rate-limit headroom while accelerating multi-coin collection
          const delay = isPriority ? 25 : (exchange.id === 'weex' ? 45 : 35);
          await new Promise(resolve => setTimeout(resolve, delay));
          return await exchange.fetchOHLCV(fSymbol, timeframe, undefined, limit);
        } catch (e: any) {
          attempt++;
          const errorMsg = e.message || '';
          const isInvalidSymbol = errorMsg.includes('-1142') || errorMsg.includes("Parameter 'symbol' is invalid") || errorMsg.includes('does not have market symbol');
          if (isInvalidSymbol) {
            return [];
          }
          const isRateLimit = errorMsg.includes('510') || errorMsg.includes('frequent') || errorMsg.includes('429') || errorMsg.includes('rate limit') || errorMsg.includes('-1000') || errorMsg.includes('unknown error');
          
          if (attempt < maxRetries) {
            ensureExchangeMarket(exchange, fSymbol);
            const sleepMs = isRateLimit 
              ? (1500 * attempt + Math.floor(Math.random() * 1000))
              : (400 + Math.floor(Math.random() * 300));
            
            console.log(`[OHLCV RETRY] Soft retry ${attempt}/${maxRetries} for ${fSymbol} (${timeframe}). Sleeping for ${sleepMs}ms...`);
            await new Promise(resolve => setTimeout(resolve, sleepMs));
          } else {
            console.log(`[OHLCV-ADAPTIVE] ${fSymbol} (${timeframe}) is temporarily unavailable after ${maxRetries} attempts on ${exchange.id || 'exchange'} (${errorMsg.slice(0, 150)}). System fell back to real-time ticker data.`);
            return [];
          }
        }
      }
      return [];
    };

    const HTF_TTL_5M_MS = 2 * 60 * 1000;
    const HTF_TTL_1H_MS = 5 * 60 * 1000;
    const HTF_TTL_4H_MS = 10 * 60 * 1000;
    const HTF_TTL_1D_MS = 15 * 60 * 1000;
    const cycleStartTs = Date.now();
    const CYCLE_BUDGET_MS = 95 * 1000;

    // Bounded concurrency worker pool (keeps up to 5 symbols in flight continuously within cycle budget)
    const workerCount = 5;
    let nextIdx = 0;
    const runSymbolWorker = async () => {
      while (nextIdx < symbolsToUpdate.length) {
        const idx = nextIdx++;
        const symbol = symbolsToUpdate[idx];
        const ex = symbolToEx[symbol];
        try {
          const currentEx = ctx.getCcxtExchange(ex);
          if (!currentEx) continue;

          const cleanCheck = normalizeSymbol(symbol);
          const isPriorityCoin = cleanCheck === 'BTCUSDT' || cleanCheck === 'ETHUSDT' || activePositionSymbolsOuter.has(cleanCheck);
          if (!isPriorityCoin && (Date.now() - cycleStartTs) > CYCLE_BUDGET_MS) {
            break;
          }

          let realFetchSymbol = symbol;
          if (ex === 'weex') {
            ensureExchangeMarket(currentEx, symbol);
            const nativeId = symbol.split(':')[0].replace(/[\/_]/g, '');
            const unified = symbol.includes(':') ? symbol : `${symbol.split(':')[0]}:USDT`;
            const market = (Object.values(currentEx.markets || {}) as any[]).find((m: any) => (m.id === nativeId || m.symbol === unified || m.symbol === symbol) && (m.swap || m.future || m.linear || m.contract));
            if (market) {
              realFetchSymbol = market.symbol;
            } else {
              realFetchSymbol = unified;
              ensureExchangeMarket(currentEx, realFetchSymbol);
            }
          }

          // Fetch 15m first, it's primary for signals
          const ohlcv15m = await fetchOHLCVSafe(currentEx, realFetchSymbol, '15m', 100, isPriorityCoin);
          if (ohlcv15m.length < 26) continue;

          const cleanSym = symbol.split(':')[0].replace(/[\/:]/g, '').toUpperCase();
          const prevRaw = GLOBAL_RAW_OHLCV[cleanSym] || {};
          const nowTs = Date.now();

          const need5m = isPriorityCoin || !Array.isArray(prevRaw['5m']) || prevRaw['5m'].length < 20 || (nowTs - Number(prevRaw._ts5m || 0)) > HTF_TTL_5M_MS;
          const need1h = !Array.isArray(prevRaw['1h']) || prevRaw['1h'].length < 20 || (nowTs - Number(prevRaw._ts1h || 0)) > HTF_TTL_1H_MS;
          const need4h = !Array.isArray(prevRaw['4h']) || prevRaw['4h'].length < 3 || (nowTs - Number(prevRaw._ts4h || 0)) > HTF_TTL_4H_MS;
          const need1d = !Array.isArray(prevRaw['1d']) || prevRaw['1d'].length < 10 || (nowTs - Number(prevRaw._ts1d || 0)) > HTF_TTL_1D_MS;

          // Fetch 1m every cycle + 5m/HTF according to freshness TTL (reduces rate-limit pressure & keeps cycle <95s)
          const [ohlcv1m, ohlcv1h, ohlcv4h, ohlcv1d, ohlcv5m] = await Promise.all([
            fetchOHLCVSafe(currentEx, realFetchSymbol, '1m', 60, isPriorityCoin),
            need1h ? fetchOHLCVSafe(currentEx, realFetchSymbol, '1h', 100, isPriorityCoin) : Promise.resolve(prevRaw['1h']),
            need4h ? fetchOHLCVSafe(currentEx, realFetchSymbol, '4h', 20, isPriorityCoin) : Promise.resolve(prevRaw['4h']),
            need1d ? fetchOHLCVSafe(currentEx, realFetchSymbol, '1d', 30, isPriorityCoin) : Promise.resolve(prevRaw['1d']),
            need5m ? fetchOHLCVSafe(currentEx, realFetchSymbol, '5m', 100, isPriorityCoin) : Promise.resolve(prevRaw['5m'])
          ]);

          if (ohlcv15m.length >= 26) {
            GLOBAL_RAW_OHLCV[cleanSym] = {
              "15m": ohlcv15m,
              "1m": ohlcv1m || [],
              "5m": ohlcv5m || [],
              "1h": ohlcv1h || [],
              "4h": ohlcv4h || [],
              "1d": ohlcv1d || [],
              _ts5m: need5m && ohlcv5m?.length ? nowTs : (prevRaw._ts5m || nowTs),
              _ts1h: need1h && ohlcv1h?.length ? nowTs : (prevRaw._ts1h || nowTs),
              _ts4h: need4h && ohlcv4h?.length ? nowTs : (prevRaw._ts4h || nowTs),
              _ts1d: need1d && ohlcv1d?.length ? nowTs : (prevRaw._ts1d || nowTs),
              _updatedAt: nowTs
            };

            const closes15 = ohlcv15m.map(h => h[4] as number);
            const highs15 = ohlcv15m.map(h => h[2] as number);
            const lows15 = ohlcv15m.map(h => h[3] as number);

            const price = closes15[closes15.length - 1];

            // RSI 15m
            let trueRsi15 = 50;
            const rsiValues = RSI.calculate({ values: closes15, period: 14 });
            if (rsiValues.length > 0) trueRsi15 = rsiValues[rsiValues.length - 1];
            
            // MACD 15m
            let macdSignal = 'NEUTRAL';
            let macdHistogram = 0;
            const macd = MACD.calculate({ values: closes15, fastPeriod: 12, slowPeriod: 26, signalPeriod: 9, SimpleMAOscillator: false, SimpleMASignal: false });
            if (macd.length > 0) {
               const latest = macd[macd.length - 1];
               macdHistogram = latest.histogram || 0;
               if (latest.histogram && latest.histogram > 0) macdSignal = 'BULLISH';
               else if (latest.histogram && latest.histogram < 0) macdSignal = 'BEARISH';
            }

            const ema50Result = (ohlcv15m.length >= 50) ? calculateEMA(closes15, 50) : price;
            const ema200Result = (ohlcv15m.length >= 200) ? calculateEMA(closes15, 200) : price;

            // HTF global trend EMA 200 on 1h (1h timescale)
            const closes1h = ohlcv1h.length > 0 ? ohlcv1h.map(h => h[4] as number) : [];
            const ema200_1hResult = closes1h.length >= 50 ? calculateEMA(closes1h, Math.min(closes1h.length, 200)) : price;

            // 4h Fair Value Gap (FVG) detection (HTF imbalances)
            let hasFvgAbove = false;
            let hasBullishFvgBelow = false;
            let hasBearishFvgAbove = false;
            if (ohlcv4h.length >= 3) {
              for (let j = 1; j < ohlcv4h.length - 1; j++) {
                const c1 = ohlcv4h[j - 1]; // Older
                const c3 = ohlcv4h[j + 1]; // Newer
                if (c1 && c3) {
                  const c1High = c1[2] as number;
                  const c1Low = c1[3] as number;
                  const c3High = c3[2] as number;
                  const c3Low = c3[3] as number;
                  
                  // 4h Bullish FVG above the price (upward magnet)
                  if (c3Low > c1High && price < c3Low) {
                    hasFvgAbove = true;
                  }
                  // 4h Bullish FVG below the price (dynamic support threat for shorts)
                  if (c3Low > c1High && price > c3Low) {
                    hasBullishFvgBelow = true;
                  }
                  // 4h Bearish FVG above the price (dynamic resistance aiding short)
                  if (c1Low > c3High && price < c1Low) {
                    hasBearishFvgAbove = true;
                  }
                }
              }
            }

            // 15m Liquidity Sweep Pattern (Swing High & Swing Low)
            const lastIdx = highs15.length - 1;
            const prevHighs = highs15.slice(Math.max(0, lastIdx - 20), lastIdx);
            const swingHigh = prevHighs.length > 0 ? Math.max(...prevHighs) : price;
            const recentHighs15 = highs15.slice(Math.max(0, lastIdx - 1));
            const currentClose = closes15[lastIdx];
            const isLiquiditySweep = Math.max(...recentHighs15) > swingHigh && currentClose < swingHigh;

            const prevLows = lows15.slice(Math.max(0, lastIdx - 20), lastIdx);
            const swingLow = prevLows.length > 0 ? Math.min(...prevLows) : price;
            const recentLows15 = lows15.slice(Math.max(0, lastIdx - 1));
            const isLiquiditySweepLow = Math.min(...recentLows15) < swingLow && currentClose > swingLow;

            // BB 15m
            let bbStatus = 'INSIDE';
            const bb = BollingerBands.calculate({ period: 20, values: closes15, stdDev: 2 });
            if (bb.length > 0) {
               const latest = bb[bb.length - 1];
               if (price > latest.upper) bbStatus = 'OVERBOUGHT';
               else if (price < latest.lower) bbStatus = 'OVERSOLD';
            }
            
            // PSAR 15m & 1m
            let psarStatus15: 'BULLISH' | 'BEARISH' = 'BULLISH';
            let lastSar15 = price;
            const psar15 = PSAR.calculate({ high: highs15, low: lows15, step: 0.02, max: 0.2 });
            if (psar15.length > 0) {
              lastSar15 = psar15[psar15.length - 1];
              psarStatus15 = closes15[closes15.length - 1] > lastSar15 ? 'BULLISH' : 'BEARISH';
            }

            let psarStatus1m: 'BULLISH' | 'BEARISH' = 'BULLISH';
            let lastSar1m = price;
            let rsi1mVal = trueRsi15;
            let isSarFlipped1m = false;
            let isSarBearishFlipped1m = false;
            let isSarBullishFlipped1m = false;
            if (ohlcv1m.length >= 15) {
               const closes1 = ohlcv1m.map(h => h[4] as number);
               const rsi1Arr = RSI.calculate({ values: closes1, period: 14 });
               if (rsi1Arr.length > 0) rsi1mVal = rsi1Arr[rsi1Arr.length - 1];
            }
            if (ohlcv1m.length >= 30) {
               const highs1 = ohlcv1m.map(h => h[2] as number);
               const lows1 = ohlcv1m.map(h => h[3] as number);
               const psar1 = PSAR.calculate({ high: highs1, low: lows1, step: 0.02, max: 0.2 });
               if (psar1.length > 5) {
                 const lastClose = ohlcv1m[ohlcv1m.length - 1][4] as number;
                 lastSar1m = psar1[psar1.length - 1];
                 psarStatus1m = lastClose > lastSar1m ? 'BULLISH' : 'BEARISH';
                 
                 for (let k = 1; k <= 5; k++) {
                     const idx = psar1.length - k;
                     const cClose = ohlcv1m[ohlcv1m.length - k][4] as number;
                     const cPsar = psar1[idx];
                     const pClose = ohlcv1m[ohlcv1m.length - k - 1][4] as number;
                     const pPsar = psar1[idx - 1];
                     
                     const cStat = cClose > cPsar ? 'BULLISH' : 'BEARISH';
                     const pStat = pClose > pPsar ? 'BULLISH' : 'BEARISH';
                     
                     if (cStat !== pStat) isSarFlipped1m = true;
                     if (cStat === 'BEARISH' && pStat === 'BULLISH') {
                         isSarBearishFlipped1m = true;
                     }
                     if (cStat === 'BULLISH' && pStat === 'BEARISH') {
                         isSarBullishFlipped1m = true;
                     }
                 }
               }
            }

            // ATR, ADX & VWAP
            const atrResult = ATR.calculate({ high: highs15, low: lows15, close: closes15, period: 14 });
            if (atrResult.length > 0) GLOBAL_ATR[cleanSym] = atrResult[atrResult.length - 1] || 0;
            try {
              if (highs15.length >= 28) {
                const adxResult = ADX.calculate({ high: highs15, low: lows15, close: closes15, period: 14 });
                if (adxResult.length > 0) GLOBAL_ADX[cleanSym] = adxResult[adxResult.length - 1].adx || 0;
              }
            } catch (e) {}

            let lastVwap = price;
            try {
               const vwapResult = VWAP.calculate({ high: highs15, low: lows15, close: closes15, volume: ohlcv15m.map(h => h[5] as number) });
               if (vwapResult.length > 0) lastVwap = vwapResult[vwapResult.length - 1];
            } catch (e) {}

            const latestHigh = highs15[highs15.length - 1];
            const latestLow = lows15[lows15.length - 1];
            const latestOpen = (ohlcv15m[ohlcv15m.length - 1][1]) as number;
            
            const bodyMax = Math.max(latestOpen, price);
            const bodyMin = Math.min(latestOpen, price);
            const topWick = latestHigh - bodyMax;
            const bottomWick = bodyMin - latestLow;
            const totalSize = (latestHigh - latestLow) || 1;

            let trend1d: 'BULLISH' | 'BEARISH' | 'NEUTRAL' = 'NEUTRAL';
            if (ohlcv1d && ohlcv1d.length >= 10) {
              const closes1d = ohlcv1d.map(h => h[4] as number);
              const ema1dVal = calculateEMA(closes1d, 10);
              trend1d = price > ema1dVal ? 'BULLISH' : 'BEARISH';
            }

            let isLiquiditySweep1h = false;
            let isLiquiditySweepLow1h = false;
            let swingHigh1h = price;
            let swingLow1h = price;
            if (ohlcv1h && ohlcv1h.length >= 15) {
              const highs1h = ohlcv1h.map(h => h[2] as number);
              const lows1h = ohlcv1h.map(h => h[3] as number);
              const closes1h = ohlcv1h.map(h => h[4] as number);
              const lastIdx1h = highs1h.length - 1;
              const prevHighs1h = highs1h.slice(Math.max(0, lastIdx1h - 15), lastIdx1h);
              const prevLows1h = lows1h.slice(Math.max(0, lastIdx1h - 15), lastIdx1h);
              swingHigh1h = prevHighs1h.length > 0 ? Math.max(...prevHighs1h) : price;
              swingLow1h = prevLows1h.length > 0 ? Math.min(...prevLows1h) : price;
              const currentHigh1h = highs1h[lastIdx1h];
              const currentLow1h = lows1h[lastIdx1h];
              const currentClose1h = closes1h[lastIdx1h];
              isLiquiditySweep1h = currentHigh1h > swingHigh1h && currentClose1h < swingHigh1h;
              isLiquiditySweepLow1h = currentLow1h < swingLow1h && currentClose1h > swingLow1h;
            }

            let localHigh5m = price;
            let localLow5m = price;
            let isLiquiditySweep5m = false;
            let isLiquiditySweepLow5m = false;
            let hasFvg5mAbove = false;
            let hasFvg5mBelow = false;
            const pointA5m = price;
            const pointB5m = price;

            if (ohlcv5m && ohlcv5m.length >= 20) {
              const closes5 = ohlcv5m.map(h => h[4] as number);
              const highs5 = ohlcv5m.map(h => h[2] as number);
              const lows5 = ohlcv5m.map(h => h[3] as number);
              
              localHigh5m = Math.max(...highs5.slice(-15));
              localLow5m = Math.min(...lows5.slice(-15));

              const lastIdx5 = highs5.length - 1;
              const prevHighs5 = highs5.slice(Math.max(0, lastIdx5 - 15), lastIdx5);
              const prevLows5 = lows5.slice(Math.max(0, lastIdx5 - 15), lastIdx5);
              const swingHigh5 = prevHighs5.length > 0 ? Math.max(...prevHighs5) : price;
              const swingLow5 = prevLows5.length > 0 ? Math.min(...prevLows5) : price;
              const recentHighs5 = highs5.slice(Math.max(0, lastIdx5 - 1));
              const recentLows5 = lows5.slice(Math.max(0, lastIdx5 - 1));
              const currentClose5 = closes5[lastIdx5];
              isLiquiditySweep5m = Math.max(...recentHighs5) > swingHigh5 && currentClose5 < swingHigh5;
              isLiquiditySweepLow5m = Math.min(...recentLows5) < swingLow5 && currentClose5 > swingLow5;

              for (let j = 1; j < ohlcv5m.length - 1; j++) {
                const c1 = ohlcv5m[j - 1];
                const c3 = ohlcv5m[j + 1];
                if (c1 && c3) {
                  const c1High = c1[2] as number;
                  const c1Low = c1[3] as number;
                  const c3High = c3[2] as number;
                  const c3Low = c3[3] as number;
                  
                  if (c1Low > c3High && price < c1Low) {
                    hasFvg5mAbove = true;
                  }
                  if (c3Low > c1High && price > c3Low) {
                    hasFvg5mBelow = true;
                  }
                }
              }
            }

            const structuralPivots = extractNearestStructuralPivots({
              highs1h: Array.isArray(ohlcv1h) ? ohlcv1h.map((h) => h[2] as number) : undefined,
              lows1h: Array.isArray(ohlcv1h) ? ohlcv1h.map((h) => h[3] as number) : undefined,
              highs5m: Array.isArray(ohlcv5m) ? ohlcv5m.map((h) => h[2] as number) : undefined,
              lows5m: Array.isArray(ohlcv5m) ? ohlcv5m.map((h) => h[3] as number) : undefined,
              price
            });

            const volumeSpikeVal = computeVolumeSpikeRatio(ohlcv15m);
            const candles1mFormatted = Array.isArray(ohlcv1m)
              ? ohlcv1m.slice(-15).map((c) => ({
                  time: c[0],
                  open: Number(c[1] || 0),
                  high: Number(c[2] || 0),
                  low: Number(c[3] || 0),
                  close: Number(c[4] || 0),
                  volume: Number(c[5] || 0)
                }))
              : [];

            GLOBAL_TRUE_OHLCV[cleanSym] = { 
                rsi1h: trueRsi15, 
                rsi15m: trueRsi15,
                rsi1m: rsi1mVal,
                macd1h: macdSignal, 
                bb1h: bbStatus,
                vwap: lastVwap, 
                sar: lastSar15,
                sar1m: lastSar1m,
                volumeSpike: volumeSpikeVal,
                psarStatus: psarStatus15,
                psarStatus1m,
                isSarFlipped1m,
                isSarBearishFlipped1m,
                isSarBullishFlipped1m,
                high: latestHigh,
                low: latestLow,
                open: latestOpen,
                close: price,
                candles1m: candles1mFormatted,
                wicks: { 
                  topPct: (((latestHigh - latestLow) / (latestLow || 1) * 100) >= 0.15) ? (topWick / totalSize) : 0, 
                  bottomPct: (((latestHigh - latestLow) / (latestLow || 1) * 100) >= 0.15) ? (bottomWick / totalSize) : 0, 
                  bodySize: bodyMax - bodyMin 
                },
                macdHistogram,
                ema50: ema50Result,
                ema200: ema200Result,
                is48hBreakout: (price < Math.min(...lows15)) ? 1 : 0,
                is48hBreakoutLow: (price > Math.max(...highs15)) ? 1 : 0,
                ema200_1h: ema200_1hResult,
                hasFvgAbove,
                hasBullishFvgBelow,
                hasBearishFvgAbove,
                isLiquiditySweep,
                isLiquiditySweepLow,
                trend1d,
                isLiquiditySweep1h,
                isLiquiditySweepLow1h,
                swingHigh1h,
                swingLow1h,
                localHigh5m,
                localLow5m,
                pivotHigh1h: structuralPivots.pivotHigh1h,
                pivotLow1h: structuralPivots.pivotLow1h,
                pivotHigh5m: structuralPivots.pivotHigh5m,
                pivotLow5m: structuralPivots.pivotLow5m,
                isLiquiditySweep5m,
                isLiquiditySweepLow5m,
                hasFvg5mAbove,
                hasFvg5mBelow,
                pointA5m,
                pointB5m,
                adx15m: GLOBAL_ADX[cleanSym] || 25,
                updatedAt: Date.now()
            };
          }
        } catch (e: any) {
          console.error(`[OHLCV] Error for ${symbol}:`, e.message);
        }
      }
    };
    const activeWorkers = Math.min(workerCount, symbolsToUpdate.length);
    if (activeWorkers > 0) {
      await Promise.all(Array.from({ length: activeWorkers }, () => runSymbolWorker()));
    }
  } catch (e: any) {
    console.error('[OHLCV] Global Error:', e.message);
  } finally {
    isUpdatingTrueOhlcv = false;
  }
}

/**
 * Lightweight BTC freshness fast loop (15m + 1h for BTC/USDT:USDT only) gated by btcFreshnessFastLoopEnabled.
 * Updates GLOBAL_TRUE_OHLCV['BTCUSDT'].regimeUpdatedAt only and never mutates full-cycle updatedAt.
 */
export async function updateBtcFreshnessFast(
  ctx: MarketDataCollectorContext,
  options?: { force?: boolean }
): Promise<boolean> {
  if (process.env.OFFLINE_MODE === '1' || process.env.TEST_MODE === '1') {
    return false;
  }
  const settings = ctx.getGlobalSettings ? ctx.getGlobalSettings() : undefined;
  if (!options?.force && settings?.btcFreshnessFastLoopEnabled !== true) {
    return false;
  }
  if (isUpdatingBtcFreshnessFast) {
    return false;
  }

  isUpdatingBtcFreshnessFast = true;
  try {
    const weex = ctx.getCcxtExchange('weex');
    if (!weex || typeof weex.fetchOHLCV !== 'function') {
      return false;
    }

    const fetchSymbol = 'BTC/USDT:USDT';
    ensureExchangeMarket(weex, fetchSymbol);

    const [ohlcv15m, ohlcv1h] = await Promise.all([
      weex.fetchOHLCV(fetchSymbol, '15m', undefined, 100),
      weex.fetchOHLCV(fetchSymbol, '1h', undefined, 100).catch(() => [])
    ]);

    if (!Array.isArray(ohlcv15m) || ohlcv15m.length < 26) {
      return false;
    }

    const GLOBAL_RAW_OHLCV = ctx.getGlobalRawOHLCV();
    const GLOBAL_TRUE_OHLCV = ctx.getGlobalTrueOHLCV();

    const prevRaw = GLOBAL_RAW_OHLCV['BTCUSDT'] || {};
    GLOBAL_RAW_OHLCV['BTCUSDT'] = {
      ...prevRaw,
      '15m': ohlcv15m,
      '1h': Array.isArray(ohlcv1h) && ohlcv1h.length > 0 ? ohlcv1h : (prevRaw['1h'] || [])
    };

    const nowTs = Date.now();
    recalculateIndicatorsForSymbol('BTCUSDT', ctx, {
      preserveUpdatedAt: true,
      setRegimeUpdatedAt: nowTs
    });

    if (Array.isArray(ohlcv1h) && ohlcv1h.length >= 50 && GLOBAL_TRUE_OHLCV['BTCUSDT']) {
      const closes1h = ohlcv1h.map((h: any) => Number(h[4]));
      GLOBAL_TRUE_OHLCV['BTCUSDT'].ema200_1h = calculateEMA(closes1h, Math.min(closes1h.length, 200));
    }

    if (GLOBAL_TRUE_OHLCV['BTCUSDT']) {
      GLOBAL_TRUE_OHLCV['BTCUSDT'].regimeUpdatedAt = nowTs;
    }

    return true;
  } catch (err: any) {
    console.warn('[BTC FAST LOOP] Warning:', err?.message || err);
    return false;
  } finally {
    isUpdatingBtcFreshnessFast = false;
  }
}

let lastWeexFundingWarningTs = 0;

export function resetLastWeexFundingWarningTsForTest(): void {
  lastWeexFundingWarningTs = 0;
}

export async function updateDerivativesData(ctx: MarketDataCollectorContext): Promise<void> {
  try {
    let funding: any = null;
    const fundingRates = ctx.getFundingRates();
    const GLOBAL_DERIVATIVES = ctx.getGlobalDerivatives();

    try {
      const ex = ctx.getCcxtExchange('weex');
      if (ex && typeof ex.fetchFundingRates === 'function') {
        funding = await ex.fetchFundingRates();
      }
    } catch (err: any) {
      funding = null;
    }

    if (!funding || typeof funding !== 'object' || Object.keys(funding).length === 0) {
      const now = Date.now();
      if (now - lastWeexFundingWarningTs >= 10 * 60 * 1000) {
        lastWeexFundingWarningTs = now;
        console.warn('[DERIVATIVES] Failed to fetch WEEX funding rates or returned empty, keeping previous rates');
      }
      return;
    }

    GLOBAL_DERIVATIVES.fundingRates = funding;
    for (const [symbol, data] of Object.entries<any>(funding)) {
      if (data && data.fundingRate !== undefined) {
        const cleanKey = symbol.split(':')[0].replace(/[\/:]/g, '');
        fundingRates[cleanKey] = data.fundingRate;
        fundingRates[symbol.replace(/[\/:]/g, '')] = data.fundingRate;
      }
    }
  } catch (e: any) { 
    console.error('Derivatives fetch error', e?.message || e); 
  }
}

export async function checkOrderBooks(ctx: MarketDataCollectorContext): Promise<void> {
  const CACHE = ctx.getCacheSignals();
  if (!CACHE || !CACHE.data) return;
  const virtualTrades = ctx.getVirtualTrades ? ctx.getVirtualTrades() : [];
  const openSymbols = new Set(
    (virtualTrades || []).filter((t: any) => t.status === 'OPEN' && t.symbol).map((t: any) => normalizeSymbol(t.symbol))
  );
  const openSignals = CACHE.data.filter((s: any) => s?.symbol && openSymbols.has(normalizeSymbol(s.symbol)));
  const topSlice = CACHE.data.slice(0, 20);
  const seenClean = new Set<string>();
  const topSignals: any[] = [];
  for (const sig of [...openSignals, ...topSlice]) {
    if (!sig?.symbol) continue;
    const norm = normalizeSymbol(sig.symbol);
    if (seenClean.has(norm)) continue;
    seenClean.add(norm);
    topSignals.push(sig);
    if (topSignals.length >= 25) break;
  }
  const weex = ctx.getCcxtExchange('weex') || new ccxt.weex({ enableRateLimit: true });
  const orderBookImbalance = ctx.getOrderBookImbalance();
  const GLOBAL_ORDER_BOOK_HISTORY = ctx.getGlobalOrderBookHistory();

  for (const signal of topSignals) {
    try {
      const symbol = signal.symbol.includes('/') ? signal.symbol : signal.symbol.replace('USDT', '/USDT');
      ensureExchangeMarket(weex, symbol);
      const ob = await weex.fetchOrderBook(symbol, 100).catch(() => null);
      if (!ob) continue;
      let bidVolume = 0; let askVolume = 0;
      const currentPrice = signal.price;
      
      let bidsTotalSize = 0, asksTotalSize = 0;
      const validBids = (ob.bids || []).filter(([p, _]: [number, number]) => p >= currentPrice * 0.85);
      const validAsks = (ob.asks || []).filter(([p, _]: [number, number]) => p <= currentPrice * 1.15);
      
      validBids.forEach(([_, amt]: [number, number]) => bidsTotalSize += amt);
      validAsks.forEach(([_, amt]: [number, number]) => asksTotalSize += amt);
      
      const avgBid = validBids.length ? bidsTotalSize / validBids.length : 0;
      const avgAsk = validAsks.length ? asksTotalSize / validAsks.length : 0;
      
      const walls: { type: 'bid'|'ask', price: number, size: number, distancePct: number }[] = [];
      
      validBids.forEach(([p, amt]: [number, number]) => {
        if (p >= currentPrice * 0.985) bidVolume += p * amt;
        if (amt > avgBid * 5 && amt * p > 5000) { // >5x avg size and >$5000 volume
          walls.push({ type: 'bid', price: p, size: amt * p, distancePct: ((currentPrice - p) / currentPrice) * 100 });
        }
      });
      
      validAsks.forEach(([p, amt]: [number, number]) => {
        if (p <= currentPrice * 1.015) askVolume += p * amt;
        if (amt > avgAsk * 5 && amt * p > 5000) { 
          walls.push({ type: 'ask', price: p, size: amt * p, distancePct: ((p - currentPrice) / currentPrice) * 100 });
        }
      });
      
      const topBidWalls = walls.filter(w => w.type === 'bid').sort((a,b) => b.size - a.size).slice(0, 3);
      const topAskWalls = walls.filter(w => w.type === 'ask').sort((a,b) => b.size - a.size).slice(0, 3);

      let askWallForce = 0;
      let bidWallForce = 0;
      topAskWalls.forEach(w => {
        if (w.distancePct <= 2.0) {
          askWallForce += (w.size / 5000) * (2.0 - w.distancePct);
        }
      });
      topBidWalls.forEach(w => {
        if (w.distancePct <= 1.5) {
          bidWallForce += (w.size / 5000) * (1.5 - w.distancePct);
        }
      });
      const wallDensityScore = Number((askWallForce - bidWallForce).toFixed(2));

      // L2 Iceberg Density Wall Detection & Smart Limit Placement
      const largestAskWall = topAskWalls.length > 0 ? topAskWalls[0] : null;
      const largestBidWall = topBidWalls.length > 0 ? topBidWalls[0] : null;

      const hasAskIceberg = largestAskWall && (largestAskWall.size >= 10000 || largestAskWall.size > (askVolume / Math.max(1, topAskWalls.length)) * 2.5);
      const hasBidIceberg = largestBidWall && (largestBidWall.size >= 10000 || largestBidWall.size > (bidVolume / Math.max(1, topBidWalls.length)) * 2.5);

      const icebergs = {
        askIceberg: hasAskIceberg ? {
          price: largestAskWall.price,
          size: largestAskWall.size,
          distancePct: largestAskWall.distancePct,
          smartSellLimit: formatPricePrecision(largestAskWall.price * 0.9997) // Front-run 0.03% below Ask Iceberg Wall
        } : null,
        bidIceberg: hasBidIceberg ? {
          price: largestBidWall.price,
          size: largestBidWall.size,
          distancePct: largestBidWall.distancePct,
          smartBuyLimit: formatPricePrecision(largestBidWall.price * 1.0003) // Front-run 0.03% above Bid Iceberg Wall
        } : null
      };

      const total = bidVolume + askVolume;
      const imbalance = total > 0 ? ((askVolume - bidVolume) / total) * 100 : 0;
      const cleanSym = normalizeSymbol(signal.symbol);
      orderBookImbalance[cleanSym] = { 
        bidVolume, 
        askVolume, 
        imbalance, 
        walls: [...topBidWalls, ...topAskWalls],
        wallDensityScore,
        bidWallForce: Number(bidWallForce.toFixed(2)),
        askWallForce: Number(askWallForce.toFixed(2)),
        icebergs
      };

      if (!GLOBAL_ORDER_BOOK_HISTORY[cleanSym]) {
        GLOBAL_ORDER_BOOK_HISTORY[cleanSym] = [];
      }
      GLOBAL_ORDER_BOOK_HISTORY[cleanSym].push({
        timestamp: Date.now(),
        bidVolume,
        askVolume,
        imbalance,
        wallDensityScore,
        walls: [...topBidWalls, ...topAskWalls]
      });
      if (GLOBAL_ORDER_BOOK_HISTORY[cleanSym].length > 120) {
        GLOBAL_ORDER_BOOK_HISTORY[cleanSym].shift();
      }
    } catch (e) {}
  }
}

export function recalculateIndicatorsForSymbol(
  cleanSym: string,
  ctx: MarketDataCollectorContext,
  options?: { preserveUpdatedAt?: boolean; setRegimeUpdatedAt?: number }
): void {
  try {
    const GLOBAL_RAW_OHLCV = ctx.getGlobalRawOHLCV();
    const GLOBAL_TRUE_OHLCV = ctx.getGlobalTrueOHLCV();
    const GLOBAL_ATR = ctx.getGlobalATR();
    const GLOBAL_ADX = ctx.getGlobalADX();

    const raw = GLOBAL_RAW_OHLCV[cleanSym];
    if (!raw || !raw['15m'] || raw['15m'].length < 26) return;
    
    const ohlcv15m = raw['15m'];
    const ohlcv1m = raw['1m'] || [];
    
    const closes15 = ohlcv15m.map((h: any) => h[4] as number);
    const highs15 = ohlcv15m.map((h: any) => h[2] as number);
    const lows15 = ohlcv15m.map((h: any) => h[3] as number);
    const price = closes15[closes15.length - 1];
    
    // RSI 15m
    let trueRsi15 = 50;
    const rsiValues = RSI.calculate({ values: closes15, period: 14 });
    if (rsiValues.length > 0) trueRsi15 = rsiValues[rsiValues.length - 1];
    
    // MACD 15m
    let macdSignal = 'NEUTRAL';
    let macdHistogram = 0;
    const macd = MACD.calculate({ values: closes15, fastPeriod: 12, slowPeriod: 26, signalPeriod: 9, SimpleMAOscillator: false, SimpleMASignal: false });
    if (macd.length > 0) {
       const latest = macd[macd.length - 1];
       macdHistogram = latest.histogram || 0;
       if (latest.histogram && latest.histogram > 0) macdSignal = 'BULLISH';
       else if (latest.histogram && latest.histogram < 0) macdSignal = 'BEARISH';
    }
    
    const ema50Result = (ohlcv15m.length >= 50) ? calculateEMA(closes15, 50) : price;
    const ema200Result = (ohlcv15m.length >= 200) ? calculateEMA(closes15, 200) : price;
    
    // 15m Liquidity Sweep
    const lastIdx = highs15.length - 1;
    const prevHighs = highs15.slice(Math.max(0, lastIdx - 20), lastIdx);
    const swingHigh = prevHighs.length > 0 ? Math.max(...prevHighs) : price;
    const currentHigh = highs15[lastIdx];
    const currentClose = closes15[lastIdx];
    const isLiquiditySweep = currentHigh > swingHigh && currentClose < swingHigh;

    const prevLows = lows15.slice(Math.max(0, lastIdx - 20), lastIdx);
    const swingLow = prevLows.length > 0 ? Math.min(...prevLows) : price;
    const currentLow = lows15[lastIdx];
    const isLiquiditySweepLow = currentLow < swingLow && currentClose > swingLow;
    
    // BB 15m
    let bbStatus = 'INSIDE';
    const bb = BollingerBands.calculate({ period: 20, values: closes15, stdDev: 2 });
    if (bb.length > 0) {
       const latest = bb[bb.length - 1];
       if (price > latest.upper) bbStatus = 'OVERBOUGHT';
       else if (price < latest.lower) bbStatus = 'OVERSOLD';
    }
    
    // PSAR 15m & 1m
    let psarStatus15: 'BULLISH' | 'BEARISH' = 'BULLISH';
    let lastSar15 = price;
    const psar15 = PSAR.calculate({ high: highs15, low: lows15, step: 0.02, max: 0.2 });
    if (psar15.length > 0) {
      lastSar15 = psar15[psar15.length - 1];
      psarStatus15 = closes15[closes15.length - 1] > lastSar15 ? 'BULLISH' : 'BEARISH';
    }
    
    let psarStatus1m: 'BULLISH' | 'BEARISH' = 'BULLISH';
    let lastSar1m = price;
    let rsi1mVal = trueRsi15;
    let isSarFlipped1m = false;
    let isSarBearishFlipped1m = false;
    let isSarBullishFlipped1m = false;
    if (ohlcv1m.length >= 15) {
       const closes1 = ohlcv1m.map((h: any) => h[4] as number);
       const rsi1Arr = RSI.calculate({ values: closes1, period: 14 });
       if (rsi1Arr.length > 0) rsi1mVal = rsi1Arr[rsi1Arr.length - 1];
    }
    if (ohlcv1m.length >= 30) {
       const highs1 = ohlcv1m.map((h: any) => h[2] as number);
       const lows1 = ohlcv1m.map((h: any) => h[3] as number);
       const psar1 = PSAR.calculate({ high: highs1, low: lows1, step: 0.02, max: 0.2 });
       if (psar1.length > 5) {
         const lastClose = ohlcv1m[ohlcv1m.length - 1][4] as number;
         lastSar1m = psar1[psar1.length - 1];
         psarStatus1m = lastClose > lastSar1m ? 'BULLISH' : 'BEARISH';
         
         for (let i = 1; i <= 5; i++) {
             const idx = psar1.length - i;
             const cClose = ohlcv1m[ohlcv1m.length - i][4] as number;
             const cPsar = psar1[idx];
             const pClose = ohlcv1m[ohlcv1m.length - i - 1][4] as number;
             const pPsar = psar1[idx - 1];
             
             const cStat = cClose > cPsar ? 'BULLISH' : 'BEARISH';
             const pStat = pClose > pPsar ? 'BULLISH' : 'BEARISH';
             
             if (cStat !== pStat) isSarFlipped1m = true;
             if (cStat === 'BEARISH' && pStat === 'BULLISH') {
                 isSarBearishFlipped1m = true;
             }
             if (cStat === 'BULLISH' && pStat === 'BEARISH') {
                 isSarBullishFlipped1m = true;
             }
         }
       }
    }
    
    // ATR, ADX & VWAP
    const atrResult = ATR.calculate({ high: highs15, low: lows15, close: closes15, period: 14 });
    if (atrResult.length > 0) GLOBAL_ATR[cleanSym] = atrResult[atrResult.length - 1] || 0;
    try {
      if (highs15.length >= 28) {
        const adxResult = ADX.calculate({ high: highs15, low: lows15, close: closes15, period: 14 });
        if (adxResult.length > 0) GLOBAL_ADX[cleanSym] = adxResult[adxResult.length - 1].adx || 0;
      }
    } catch (e) {}
    
    let lastVwap = price;
    try {
       const vwapResult = VWAP.calculate({ high: highs15, low: lows15, close: closes15, volume: ohlcv15m.map((h: any) => h[5] as number) });
       if (vwapResult.length > 0) lastVwap = vwapResult[vwapResult.length - 1];
    } catch (e) {}
    
    const latestHigh = highs15[highs15.length - 1];
    const latestLow = lows15[lows15.length - 1];
    const latestOpen = ohlcv15m[ohlcv15m.length - 1][1] as number;
    
    const bodyMax = Math.max(latestOpen, price);
    const bodyMin = Math.min(latestOpen, price);
    const topWick = latestHigh - bodyMax;
    const bottomWick = bodyMin - latestLow;
    const totalSize = (latestHigh - latestLow) || 1;

    const volumeSpikeVal = computeVolumeSpikeRatio(ohlcv15m);
    const candles1mFormatted = Array.isArray(ohlcv1m)
      ? ohlcv1m.slice(-15).map((c: any) => ({
          time: c[0],
          open: Number(c[1] || 0),
          high: Number(c[2] || 0),
          low: Number(c[3] || 0),
          close: Number(c[4] || 0),
          volume: Number(c[5] || 0)
        }))
      : [];
    
    const prevEntry = GLOBAL_TRUE_OHLCV[cleanSym] || {};
    const nextUpdatedAt = options?.preserveUpdatedAt ? prevEntry.updatedAt : Date.now();
    const nextRegimeUpdatedAt = typeof options?.setRegimeUpdatedAt === 'number'
      ? options.setRegimeUpdatedAt
      : prevEntry.regimeUpdatedAt;

    GLOBAL_TRUE_OHLCV[cleanSym] = {
        ...prevEntry, // Preserve other values like FVG
        rsi1h: trueRsi15, 
        rsi15m: trueRsi15,
        rsi1m: rsi1mVal,
        macd1h: macdSignal, 
        bb1h: bbStatus,
        vwap: lastVwap, 
        sar: lastSar15,
        sar1m: lastSar1m,
        volumeSpike: volumeSpikeVal,
        psarStatus: psarStatus15,
        psarStatus1m,
        isSarFlipped1m,
        isSarBearishFlipped1m,
        isSarBullishFlipped1m,
        high: latestHigh,
        low: latestLow,
        open: latestOpen,
        close: price,
        candles1m: candles1mFormatted,
        wicks: { 
          topPct: (((latestHigh - latestLow) / (latestLow || 1) * 100) >= 0.15) ? (topWick / totalSize) : 0, 
          bottomPct: (((latestHigh - latestLow) / (latestLow || 1) * 100) >= 0.15) ? (bottomWick / totalSize) : 0, 
          bodySize: bodyMax - bodyMin 
        },
        macdHistogram,
        ema50: ema50Result,
        ema200: ema200Result,
        is48hBreakout: (price < Math.min(...lows15)) ? 1 : 0,
        is48hBreakoutLow: (price > Math.max(...highs15)) ? 1 : 0,
        isLiquiditySweep,
        isLiquiditySweepLow,
        adx15m: GLOBAL_ADX[cleanSym] || 25,
        updatedAt: nextUpdatedAt,
        ...(nextRegimeUpdatedAt !== undefined ? { regimeUpdatedAt: nextRegimeUpdatedAt } : {})
    };

    if (ctx.onIndicatorsUpdated) {
      ctx.onIndicatorsUpdated(cleanSym);
    }
  } catch (e: any) {
    console.error(`[OHLCV-LOCAL] Error recalculating indicators for ${cleanSym}:`, e.message);
  }
}

export function updateLocalCandlesForSymbol(cleanSym: string, finalPrice: number, volumeDelta: number, ctx: MarketDataCollectorContext): void {
  try {
    const GLOBAL_RAW_OHLCV = ctx.getGlobalRawOHLCV();
    const raw = GLOBAL_RAW_OHLCV[cleanSym];
    if (!raw) return;
    
    const now = Date.now();
    let updated = false;
    
    for (const tf of ['1m', '15m'] as const) {
      const duration = tf === '1m' ? 60000 : 15 * 60000;
      const candles = raw[tf];
      if (!candles || candles.length === 0) continue;
      
      const lastCandle = candles[candles.length - 1];
      const bucketStart = Math.floor(now / duration) * duration;
      
      if (lastCandle[0] === bucketStart) {
        lastCandle[4] = finalPrice; // Close
        lastCandle[2] = Math.max(lastCandle[2], finalPrice); // High
        lastCandle[3] = Math.min(lastCandle[3], finalPrice); // Low
        lastCandle[5] += volumeDelta * 0.1; // Scale volume slightly for tickers
        updated = true;
      } else if (now >= lastCandle[0] + duration) {
        const newCandle = [bucketStart, finalPrice, finalPrice, finalPrice, finalPrice, volumeDelta * 0.1];
        candles.push(newCandle);
        if (candles.length > 150) {
          candles.shift();
        }
        updated = true;
      }
    }
    
    if (updated) {
      recalculateIndicatorsForSymbol(cleanSym, ctx);
    }
  } catch (e: any) {
    console.error(`[OHLCV-LOCAL] Error updating candles for ${cleanSym}:`, e.message);
  }
}

export function getWallAdjustedTp(symbol: string, isSell: boolean, currentPrice: number, targetTpPrice: number, ctx: MarketDataCollectorContext): number {
  const cleanSym = normalizeSymbol(symbol);
  const orderBookImbalance = ctx.getOrderBookImbalance();
  const obData = orderBookImbalance[cleanSym];
  if (!obData || !obData.walls) return targetTpPrice;

  if (isSell) {
    // SHORT: Find bid walls below currentPrice but above targetTpPrice, within 1.5% from current price
    const bidWalls = obData.walls.filter((w: any) => w.type === 'bid' && w.price < currentPrice && w.price >= currentPrice * 0.985);
    if (bidWalls.length === 0) return targetTpPrice;

    bidWalls.sort((a: any, b: any) => b.price - a.price);
    for (const wall of bidWalls) {
      if (wall.price > targetTpPrice) {
        const adjustedTp = formatPricePrecision(wall.price * 1.0005);
        if (adjustedTp < currentPrice) {
          console.log(`[ORDER BOOK FILTER] Adjusting TP for ${symbol} SHORT from ${targetTpPrice} to ${adjustedTp} to front-run bid wall at ${wall.price} (size: $${wall.size.toFixed(0)})`);
          return adjustedTp;
        }
      }
    }
    return targetTpPrice;
  } else {
    // LONG: Find ask walls above currentPrice but below targetTpPrice, within 3.5% from current price
    const askWalls = obData.walls.filter((w: any) => w.type === 'ask' && w.price > currentPrice && w.price <= currentPrice * 1.035);
    if (askWalls.length === 0) return targetTpPrice;

    askWalls.sort((a: any, b: any) => a.price - b.price);
    for (const wall of askWalls) {
      if (wall.price < targetTpPrice) {
        const adjustedTp = formatPricePrecision(wall.price * 0.9995);
        if (adjustedTp > currentPrice) {
          console.log(`[ORDER BOOK FILTER] Adjusting TP for ${symbol} LONG from ${targetTpPrice} to ${adjustedTp} to front-run ask wall at ${wall.price} (size: $${wall.size.toFixed(0)})`);
          return adjustedTp;
        }
      }
    }
    return targetTpPrice;
  }
}

export class MarketDataCollectorService {
  private ctx: MarketDataCollectorContext;
  private trueOhlcvInterval: NodeJS.Timeout | null = null;
  private derivativesInterval: NodeJS.Timeout | null = null;
  private orderBooksInterval: NodeJS.Timeout | null = null;

  constructor(ctx: MarketDataCollectorContext) {
    this.ctx = ctx;
  }

  public async updateTrueOHLCV(): Promise<void> {
    return updateTrueOHLCV(this.ctx);
  }

  public async updateBtcFreshnessFast(options?: { force?: boolean }): Promise<boolean> {
    return updateBtcFreshnessFast(this.ctx, options);
  }

  public async updateDerivativesData(): Promise<void> {
    return updateDerivativesData(this.ctx);
  }

  public async checkOrderBooks(): Promise<void> {
    return checkOrderBooks(this.ctx);
  }

  public recalculateIndicatorsForSymbol(cleanSym: string): void {
    return recalculateIndicatorsForSymbol(cleanSym, this.ctx);
  }

  public updateLocalCandlesForSymbol(cleanSym: string, finalPrice: number, volumeDelta: number): void {
    return updateLocalCandlesForSymbol(cleanSym, finalPrice, volumeDelta, this.ctx);
  }

  public getWallAdjustedTp(symbol: string, isSell: boolean, currentPrice: number, targetTpPrice: number): number {
    return getWallAdjustedTp(symbol, isSell, currentPrice, targetTpPrice, this.ctx);
  }

  public startBackgroundSchedules(): void {
    const isMain = this.ctx.isMainThread();
    if (isMain) {
      this.derivativesInterval = setInterval(() => this.updateDerivativesData(), 5 * 60 * 1000);
      this.updateDerivativesData();
    }
    // Worker thread OHLCV and orderbook intervals are managed centrally via runGuarded in server.ts to prevent duplicate schedules.
  }

  public stopBackgroundSchedules(): void {
    if (this.trueOhlcvInterval) clearInterval(this.trueOhlcvInterval);
    if (this.derivativesInterval) clearInterval(this.derivativesInterval);
    if (this.orderBooksInterval) clearInterval(this.orderBooksInterval);
  }
}
