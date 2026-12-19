import express from 'express';
import type { Request, Response, Router } from 'express';
import { formatPricePrecision } from '../utils/pricePrecision.ts';
import { calculateSMA, calculateEMA, calculateRSI } from '../quant.ts';
import { cleanSymbol as normalizeCleanSymbol, findTickerInMap } from '../utils/symbolUtils.ts';
import { normalizeExchangeId } from '../services/activeExchange.ts';

export interface MarketRouterContext {
  getSignalsCache: () => any;
  getMarketPulse: () => any;
  getSocialSentiment: () => any;
  getIsCircuitBreakerActive: () => boolean;
  getLastBtcShockTime: () => number;
  getFundingRates: () => Record<string, number>;
  getGlobalCcxtTickers: () => Record<string, any>;
  getWsTickers: () => Record<string, any>;
  getCcxtExchanges: () => Record<string, any>;
  getOhlcvCache: () => Record<string, { data: any[]; timestamp: number }>;
  getGlobalSettings: () => any;
  getRestBlockedExchanges: () => Set<string>;
  log400?: (path: string, error: string) => void;
}

export function createMarketRouter(ctx: MarketRouterContext): Router {
  const router = express.Router();

  // GET /api/search
  router.get('/search', (req: Request, res: Response) => {
    const qStr = req.query.q as string;
    if (!qStr || qStr.length < 1) return res.json({ success: true, data: [] });
    const q = qStr.toLowerCase().trim();
    const qClean = q.replace(/[^a-z0-9]/gi, '');

    const results: any[] = [];
    const added = new Set<string>();

    const GLOBAL_CCXT_TICKERS = ctx.getGlobalCcxtTickers();
    const wsTickers = ctx.getWsTickers();

    // Restrict search strictly to WEEX as requested by user
    const exchanges = ['weex'];
    for (const ex of exchanges) {
      const listCCXT = GLOBAL_CCXT_TICKERS[ex] || {};
      
      // Also include WS tickers
      const exCapitalized = ex.charAt(0).toUpperCase() + ex.slice(1);
      const listWS = (wsTickers as any)[exCapitalized] || {};
      
      const allKeys = new Set([...Object.keys(listCCXT), ...Object.keys(listWS)]);

      for (const sym of allKeys) {
        const symLower = sym.toLowerCase();
        const symCleanAll = symLower.replace(/[^a-z0-9]/gi, '');
        const baseCoin = sym.split(/[\/:\-_]/)[0].toLowerCase();
        const baseCoinClean = baseCoin.replace(/[^a-z0-9]/gi, '');

        // Exact base match ("m"), exact symbol match ("musdt"), or starts with
        const isMatch = baseCoinClean === qClean || 
                        baseCoinClean.startsWith(qClean) ||
                        symCleanAll === qClean || 
                        symCleanAll.startsWith(qClean) || 
                        symCleanAll.startsWith(qClean + 'usdt') ||
                        symLower.includes(q);
                        
        if (!isMatch) continue;

        const t1 = listCCXT[sym];
        const t2 = listWS[sym];
        const t = t1 || t2;
        if (!t) continue;
        
        const clean = sym.replace(/[\/:]/g, '').toUpperCase();
        const targetExchange = `${clean}:${ex}`;
        if (!added.has(targetExchange)) {
          added.add(targetExchange);
          
          const price = t.last || t.close || t.bid || (t.askQty ? t.ask : 0) || parseFloat(t.price || 0) || 0;
          if (price <= 0) {
            continue;
          }

          const volume = t.quoteVolume || t.baseVolume || parseFloat(t.vol || t.v || 0) || 0;
          const pct = t.percentage || parseFloat(t.change || 0) || 0;

          results.push({
            symbol: t.symbol || sym,
            rawSymbol: sym,
            coin: (t.symbol || sym).split(/[\/:\-_]/)[0] || sym,
            exchange: ex,
            price: price,
            change24h: pct,
            volume: volume,
            type: '🔍 РЫНОК', // "MARKET" signal type
            signal: 'MANUAL',
            riskLevel: 'UNKNOWN',
            aiScore: 0,
          });
        }
      }
    }

    try {
      // Sort by exact match first, then volume descending
      results.sort((a, b) => {
        if (!a || !b) return 0;
        const aClean = (a.symbol || '').toString().replace(/[^a-z0-9]/gi, '').toLowerCase();
        const bClean = (b.symbol || '').toString().replace(/[^a-z0-9]/gi, '').toLowerCase();
        const aCoin = (a.coin || '').toString().replace(/[^a-z0-9]/gi, '').toLowerCase();
        const bCoin = (b.coin || '').toString().replace(/[^a-z0-9]/gi, '').toLowerCase();
        
        const qCoin = qClean.endsWith('usdt') ? qClean.replace(/usdt$/, '') : qClean;

        const aExact = aClean === qClean || aClean === qClean + 'usdt' || aCoin === qClean || aCoin === qCoin;
        const bExact = bClean === qClean || bClean === qClean + 'usdt' || bCoin === qClean || bCoin === qCoin;
        
        if (aExact && !bExact) return -1;
        if (!aExact && bExact) return 1;
        
        const volA = Number(a.volume) || 0;
        const volB = Number(b.volume) || 0;
        return volB - volA;
      });
    } catch (err: any) {
      console.error("Search sort error:", err);
    }
    
    // Dedup
    const dedupResults: any[] = [];
    const symbolSet = new Set<string>();
    for (const r of results) {
      if (!r) continue;
      const pureSym = r.symbol ? r.symbol.toString().replace(/[\/:\-_]/g, '').toUpperCase() : '';
      if (pureSym && !symbolSet.has(pureSym)) {
        symbolSet.add(pureSym);
        dedupResults.push(r);
      }
    }

    return res.json({ success: true, data: dedupResults.slice(0, 50) });
  });

  // GET /api/signals
  router.get('/signals', (req: Request, res: Response) => {
    const signalsCache = ctx.getSignalsCache();
    const lastBtcShockTime = ctx.getLastBtcShockTime();
    res.json({ 
      success: true, 
      data: signalsCache?.data || [], 
      marketRegime: signalsCache?.marketRegime || 'NEUTRAL',
      regimeDetails: signalsCache?.regimeDetails,
      marketHealth: signalsCache?.marketHealth,
      btcTrend24h: signalsCache?.btcTrend24h ?? 0,
      regimeReal: signalsCache?.regimeReal,
      shadowRegimeReal: signalsCache?.shadowRegimeReal,
      regimeLegacy: signalsCache?.regimeLegacy,
      marketPulse: ctx.getMarketPulse(),
      socialSentiment: ctx.getSocialSentiment(),
      isCircuitBreakerActive: ctx.getIsCircuitBreakerActive(),
      isBtcShockLock: (Date.now() - lastBtcShockTime) < (15 * 60 * 1000),
      btcShockRemainingSeconds: Math.max(0, Math.ceil((15 * 60 * 1000 - (Date.now() - lastBtcShockTime)) / 1000))
    });
  });

  // GET /api/funding-arbitrage
  router.get('/funding-arbitrage', (req: Request, res: Response) => {
    try {
      const opportunities: any[] = [];
      const signalsCache = ctx.getSignalsCache();
      const signals = signalsCache?.data || [];
      const fundingRates = ctx.getFundingRates() || {};
      const globalCcxt = ctx.getGlobalCcxtTickers ? (ctx.getGlobalCcxtTickers() || {}) : {};
      const wsTickers = ctx.getWsTickers ? (ctx.getWsTickers() || {}) : {};
      const weexCcxt = globalCcxt['weex'] || {};
      const weexWs = wsTickers['Weex'] || wsTickers['weex'] || {};

      for (const [key, rate] of Object.entries<number>(fundingRates)) {
        const fundingRateDecimal = Number(rate);
        if (!Number.isFinite(fundingRateDecimal) || Math.abs(fundingRateDecimal) < 0.0001) continue;

        const cleanSym = normalizeCleanSymbol(key);
        const sig = signals.find((s: any) => normalizeCleanSymbol(s.symbol || s.rawSymbol || '') === cleanSym);
        const ccxtTicker = findTickerInMap(key, weexCcxt) || findTickerInMap(cleanSym, weexCcxt);
        const wsTicker = findTickerInMap(key, weexWs) || findTickerInMap(cleanSym, weexWs);

        const price = Number(ccxtTicker?.last || wsTicker?.last || sig?.price || sig?.close || 0);
        if (!Number.isFinite(price) || price <= 0) continue;

        const volume24h = Number(ccxtTicker?.quoteVolume || wsTicker?.quoteVolume || sig?.volume24h || sig?.volume || 0);
        const absRate = Math.abs(fundingRateDecimal);
        const fundingRateApy = Number((absRate * 3 * 365 * 100).toFixed(2));
        const dailyYieldPct = Number((absRate * 3 * 100).toFixed(4));
        const dailyYieldUsd10k = Number(((10000 * dailyYieldPct) / 100).toFixed(2));
        const fundingYield8hPct = Number((absRate * 100).toFixed(4));

        let strategyType = 'DIRECTIONAL_FUNDING_SHORT';
        let strategyName = 'Направленный Funding Short';
        let riskLevel = 'HIGH';
        let aiRecommendation = 'Положительный funding благоприятствует шорту, но одна фьючерсная нога сохраняет ценовой и ликвидационный риск.';

        if (fundingRateDecimal < -0.0005) {
          strategyType = 'FUNDING_SQUEEZE_LONG';
          strategyName = 'Направленный Funding Long';
          riskLevel = 'HIGH';
          aiRecommendation = 'Отрицательный funding благоприятствует лонгу; сквиз и выплаты не гарантированы, ценовой риск сохраняется.';
        } else if (fundingRateApy > 100) {
          strategyType = 'HIGH_YIELD_DIRECTIONAL_SHORT';
          strategyName = 'Высокий Funding / Short';
          riskLevel = 'HIGH';
          aiRecommendation = 'Высокая текущая ставка не гарантирует будущие выплаты; это направленный шорт, а не арбитраж.';
        }

        opportunities.push({
          symbol: cleanSym,
          exchange: sig?.exchange || 'weex',
          fundingRate: fundingRateDecimal,
          fundingRateApy,
          dailyYieldPct,
          dailyYieldUsd10k,
          strategyType,
          strategyName,
          riskLevel,
          fundingYield8hPct,
          executionModel: 'DIRECTIONAL_SINGLE_LEG_VIRTUAL',
          deltaNeutral: false,
          fundingEstimate: 'CONSTANT_RATE_GROSS_BEFORE_COSTS',
          minHoldingHours: 8,
          aiRecommendation,
          price: formatPricePrecision(price),
          volume24h
        });
      }

      opportunities.sort((a, b) => b.fundingRateApy - a.fundingRateApy);

      res.json({
        success: true,
        count: opportunities.length,
        opportunities: opportunities.slice(0, 50)
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // GET /api/market/all-tickers
  router.get('/market/all-tickers', (req: Request, res: Response) => {
    const GLOBAL_CCXT_TICKERS = ctx.getGlobalCcxtTickers();
    const result: Record<string, any[]> = {};
    const weexTickers = GLOBAL_CCXT_TICKERS['weex'] || {};
    const array: any[] = [];
    for (const rawSymbol in weexTickers) {
      const t = weexTickers[rawSymbol];
      const cleanSym = rawSymbol.replace(/:.*$/, '').replace('/', '');
      const base = rawSymbol.split('/')[0] || '';
      const quote = rawSymbol.split('/')[1]?.split(':')[0] || '';
      
      array.push({
        rawSymbol,
        symbol: cleanSym,
        base,
        quote,
        price: t.last ?? t.close ?? t.bid ?? 0,
        change24h: t.percentage ?? t.percentageChange ?? 0,
        high: t.high ?? 0,
        low: t.low ?? 0,
        volume: t.quoteVolume ?? t.volume ?? 0,
        baseVolume: t.baseVolume ?? 0
      });
    }
    result['weex'] = array;
    res.json({ success: true, exchanges: result });
  });

  // GET /api/market/indicator-summary
  router.get('/market/indicator-summary', async (req: Request, res: Response) => {
    const { exchange, symbol, tf } = req.query;
    if (!symbol) {
      return res.status(400).json({ success: false, error: 'Symbol is required' });
    }
    const globalSettings = ctx.getGlobalSettings();
    const rawExchange = typeof exchange === 'string' ? exchange.trim().toLowerCase() : '';
    if (rawExchange && rawExchange !== 'weex' && rawExchange !== 'real') {
      return res.status(404).json({ success: false, error: `Exchange ${rawExchange} not found` });
    }
    const exName = rawExchange === 'real'
      ? normalizeExchangeId(globalSettings?.exchangeApiConfig?.exchange)
      : normalizeExchangeId(rawExchange || 'weex');
    const timeframe = (tf as string) || '15m';

    const ccxtExchanges = ctx.getCcxtExchanges();
    const ex = exName === 'weex' ? ccxtExchanges?.weex : undefined;
    if (!ex) {
      return res.status(404).json({ success: false, error: `Exchange ${rawExchange || exName} not found` });
    }

    try {
      let realSymbol = symbol as string;
      if (!realSymbol.includes('/')) {
        const matches = realSymbol.match(/^([A-Z0-9]+)(USDT)$/);
        if (matches) realSymbol = `${matches[1]}/${matches[2]}`;
        else if (!realSymbol.includes(':')) realSymbol = realSymbol + '/USDT'; 
      }

      if (ex.markets && !ex.markets[realSymbol]) {
        const bases = realSymbol.split(':');
        const withoutColon = bases[0];
        const withColon = withoutColon.includes('/') ? `${withoutColon}:USDT` : `${withoutColon}/USDT:USDT`;
        if (ex.markets[withColon]) realSymbol = withColon;
        else if (ex.markets[withoutColon]) realSymbol = withoutColon;
      }

      const cacheKey = `${exName}_${realSymbol.replace(/[\/:]/g, '_')}_${timeframe}`;
      let ohlcv: any[] = [];
      const ohlcvCache = ctx.getOhlcvCache();
      
      if (ohlcvCache[cacheKey] && (Date.now() - ohlcvCache[cacheKey].timestamp < 60000)) {
        ohlcv = ohlcvCache[cacheKey].data;
      } else {
        ohlcv = await ex.fetchOHLCV(realSymbol, timeframe, undefined, 100);
        ohlcvCache[cacheKey] = { data: ohlcv, timestamp: Date.now() };
      }

      if (!ohlcv || ohlcv.length === 0) {
        return res.status(404).json({ success: false, error: 'OHLCV data could not be fetched for technical summary.' });
      }

      const closes = ohlcv.map(x => x[4]);
      const highs = ohlcv.map(x => x[2]);
      const lows = ohlcv.map(x => x[3]);
      const currentPrice = closes[closes.length - 1];

      const rsiValues = calculateRSI(closes, 14);
      const sma20 = calculateSMA(closes, 20);
      const ema20 = calculateEMA(closes, 20);

      const rsi = rsiValues.length > 0 ? rsiValues[rsiValues.length - 1] : 50;
      const sma = sma20.length > 0 ? sma20[sma20.length - 1] : currentPrice;
      const ema = ema20.length > 0 ? ema20[ema20.length - 1] : currentPrice;

      let score = 0;
      if (rsi > 70) score -= 3;
      else if (rsi > 60) score -= 1;
      else if (rsi < 30) score += 3;
      else if (rsi < 40) score += 1;

      if (currentPrice > ema) score += 2;
      else score -= 2;

      if (currentPrice > sma) score += 2;
      else score -= 2;

      const recentHighs = highs.slice(-10);
      const recentLows = lows.slice(-10);
      const localResistance = Math.max(...recentHighs);
      const localSupport = Math.min(...recentLows);

      let recommendation = 'NEUTRAL';
      if (score >= 6) recommendation = 'STRONG BUY';
      else if (score >= 2) recommendation = 'BUY';
      else if (score <= -6) recommendation = 'STRONG SELL';
      else if (score <= -2) recommendation = 'SELL';

      res.json({
        success: true,
        symbol: realSymbol,
        price: currentPrice,
        rsi: Number(rsi.toFixed(2)),
        sma20: formatPricePrecision(sma),
        ema20: formatPricePrecision(ema),
        score,
        recommendation,
        support: localSupport,
        resistance: localResistance
      });

    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // GET /api/ticker
  router.get('/ticker', (req: Request, res: Response) => {
    const { symbol, exchange } = req.query;
    if (!symbol) {
      if (ctx.log400) ctx.log400('/api/ticker', 'Symbol is required');
      return res.status(400).json({ success: false, error: 'Symbol is required' });
    }
    const globalSettings = ctx.getGlobalSettings();
    const rawExchange = typeof exchange === 'string' ? exchange.trim().toLowerCase() : '';
    if (rawExchange && rawExchange !== 'weex' && rawExchange !== 'real') {
      return res.status(404).json({ success: false, error: 'Ticker not found' });
    }
    const exName = rawExchange === 'real'
      ? normalizeExchangeId(globalSettings?.exchangeApiConfig?.exchange)
      : normalizeExchangeId(rawExchange || 'weex');
    const GLOBAL_CCXT_TICKERS = ctx.getGlobalCcxtTickers();
    if (exName === 'weex' && GLOBAL_CCXT_TICKERS['weex']) {
      const searchSym = (symbol as string).toUpperCase();
      const ccxtSymbol = Object.keys(GLOBAL_CCXT_TICKERS[exName]).find(s => {
        const normalized = s.replace('/', '').replace(/:.*$/, '');
        return normalized === searchSym;
      });
      if (ccxtSymbol && GLOBAL_CCXT_TICKERS[exName][ccxtSymbol]) {
        const ticker = GLOBAL_CCXT_TICKERS[exName][ccxtSymbol];
        return res.json({ success: true, price: ticker.last || ticker.close || ticker.bid });
      }
    }

    res.status(404).json({ success: false, error: 'Ticker not found' });
  });

  return router;
}
