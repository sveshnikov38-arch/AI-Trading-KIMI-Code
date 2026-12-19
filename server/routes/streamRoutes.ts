import express from 'express';
import type { Request, Response, Router } from 'express';
import { cleanSymbol } from '../utils/symbolUtils.ts';
import { formatPricePrecision } from '../utils/pricePrecision.ts';
import { OWNER_ID } from '../config/owner.ts';

export interface StreamRouterContext {
  getSignalsCache: () => any;
  getMarketPulse: () => any;
  getSocialSentiment: () => any;
  getVirtualTrades: () => any[];
  getVirtualBalance: () => number;
  setVirtualBalance?: (bal: number) => void;
  saveBalanceDB?: () => void;
  saveTradeDB?: (trade: any) => Promise<void> | void;
  commitPaperOpenTx?: (params: any) => Promise<any>;
  getProlivPeaks: () => any[];
  getAgentExchangeLogs: () => any[];
  getCachedDB: () => any;
  getWsTickers: () => Record<string, any>;
  getGlobalCcxtTickers: () => Record<string, any>;
  findTickerInMap: (sym: string, map: any) => any;
  streamEmitter: {
    on: (event: string, listener: (...args: any[]) => void) => any;
    off: (event: string, listener: (...args: any[]) => void) => any;
    emit: (event: string, ...args: any[]) => boolean;
  };
  getFundingRates: () => Record<string, number>;
  isFetchingGlobalTickers?: () => boolean;
  updateGlobalTickers?: () => void;
  historyData?: Record<string, any[]>;
  globalTrueOhlcv?: Record<string, any>;
  serverStartTime?: number;
  getStartOfDayBalance?: () => number;
  getStartOfDayRealBalance?: () => number;
  getStartOfWeekBalance?: () => number;
}

export function createStreamRouter(ctx: StreamRouterContext): Router {
  const router = express.Router();

  // GET /api/stream
  router.get('/stream', (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    let lastDataHash = '';
    let lastFullSendTime = 0;

    const sendData = (force = false) => {
      const virtualTrades = ctx.getVirtualTrades();
      const dbDataForSse = ctx.getCachedDB();
      const signalsCache = ctx.getSignalsCache();

      const nonClosedTrades = virtualTrades.filter((t: any) => t.status !== 'CLOSED');
      const recentClosedTrades = virtualTrades
        .filter((t: any) => t.status === 'CLOSED')
        .sort((a: any, b: any) => (b.closeTime || 0) - (a.closeTime || 0))
        .map((t: any) => {
          // Send lean closed trades without heavy decisionTrace/gateDiagnostics
          const { decisionTrace, gateDiagnostics, correlationContext, ...lean } = t;
          return lean;
        });
      const streamedPaperTrades = [...nonClosedTrades, ...recentClosedTrades];

      const data = {
        signals: signalsCache?.data || [],
        marketHealth: signalsCache?.marketHealth || 50,
        marketPulse: ctx.getMarketPulse(),
        socialSentiment: ctx.getSocialSentiment(),
        marketRegime: signalsCache?.marketRegime || 'FLAT',
        btcTrend24h: signalsCache?.btcTrend24h || 0,
        paperTrades: streamedPaperTrades,
        balance: ctx.getVirtualBalance(),
        startOfDayBalance: ctx.getStartOfDayBalance ? ctx.getStartOfDayBalance() : undefined,
        startOfDayRealBalance: ctx.getStartOfDayRealBalance ? ctx.getStartOfDayRealBalance() : undefined,
        startOfWeekBalance: ctx.getStartOfWeekBalance ? ctx.getStartOfWeekBalance() : undefined,
        uiStatsResetTimestamp: dbDataForSse?.settings?.main?.uiStatsResetTimestamp || 0,
        prolivPeaks: ctx.getProlivPeaks(),
        retrospectiveMemory: dbDataForSse.retrospectiveMemory || [],
        agentExchangeLogs: ctx.getAgentExchangeLogs()
      };

      // Оптимизация трафика: сравниваем быструю сигнатуру состояния, чтобы не забивать VPN дубликатами
      const sigsCount = data.signals.length;
      const topSig = data.signals[0] ? `${data.signals[0].symbol}_${data.signals[0].price}_${data.signals[0].aiScore}` : '';
      const openTradesCount = virtualTrades.filter((t: any) => t.status === 'OPEN').length;
      const curHash = `${sigsCount}_${topSig}_${openTradesCount}_${data.balance}_${data.marketHealth}_${data.prolivPeaks.length}_${data.uiStatsResetTimestamp}`;
      const now = Date.now();

      if (!force && curHash === lastDataHash && (now - lastFullSendTime < 10000)) {
        // Данные не изменились — отправляем легковесный heartbeat вместо повторного 500 КБ JSON
        res.write(`event: heartbeat\ndata: {"ts":${now}}\n\n`);
        return;
      }

      lastDataHash = curHash;
      lastFullSendTime = now;
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    sendData(true);

    const onUpdate = () => sendData(false);
    ctx.streamEmitter.on('signals_updated', onUpdate);

    // Heartbeat каждые 3 секунды с отправкой события 'heartbeat' для моментального обнаружения обрыва VPN на клиенте
    const fallbackPing = setInterval(() => {
      try {
        res.write(`event: heartbeat\ndata: {"ts":${Date.now()}}\n\n`);
        res.write(': ping\n\n');
      } catch (err) {
        // соединение прервано
      }
    }, 3000);

    req.on('close', () => {
      ctx.streamEmitter.off('signals_updated', onUpdate);
      clearInterval(fallbackPing);
    });
  });

  // GET /api/stream/prices
  router.get('/stream/prices', (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    let lastSentPrices: Record<string, number> = {};
    let lastPriceSendTime = 0;

    const sendPrices = (forceAll = false) => {
      const now = Date.now();
      // Троттлинг: отправка цен не чаще чем раз в 300 мс для защиты от переполнения сокета VPN
      if (!forceAll && (now - lastPriceSendTime < 300)) {
        return;
      }

      const prices: Record<string, number> = {};
      const symbolsToInclude = new Set<string>();

      ['BTC/USDT', 'ETH/USDT', 'SOL/USDT'].forEach(s => symbolsToInclude.add(s));

      const virtualTrades = ctx.getVirtualTrades();
      virtualTrades.filter(t => t.status === 'OPEN').forEach(t => symbolsToInclude.add(t.symbol));

      const signalsCache = ctx.getSignalsCache();
      if (signalsCache?.data) {
        signalsCache.data.slice(0, 50).forEach((s: any) => symbolsToInclude.add(s.symbol));
      }

      const cleanSymbolsToInclude = new Set<string>();
      symbolsToInclude.forEach(s => {
        cleanSymbolsToInclude.add(s.replace(/[\/:]/g, ''));
        cleanSymbolsToInclude.add(s);
      });

      const wsTickers = ctx.getWsTickers();
      for (const ex in wsTickers) {
        if (!wsTickers[ex]) continue;
        Object.values(wsTickers[ex]).forEach((t: any) => {
          const tPure = t.pair.replace(/[\/:]/g, '').toUpperCase();
          if (symbolsToInclude.has(t.pair) || cleanSymbolsToInclude.has(tPure)) {
            const lastPrice = t.last || t.bid || t.close;
            if (lastPrice) {
              prices[t.pair] = lastPrice;
              prices[tPure] = lastPrice;
              const base = t.pair.split('/')[0].toUpperCase();
              const quote = t.pair.split('/')[1]?.split(':')[0].toUpperCase();
              if (base && quote) prices[`${base}/${quote}`] = lastPrice;
            }
          }
        });
      }

      const globalCcxt = ctx.getGlobalCcxtTickers();
      symbolsToInclude.forEach(sym => {
        const symPure = sym.replace(/[\/:]/g, '');
        if (prices[sym] || prices[symPure]) return;
        for (const ex in globalCcxt) {
          const tick = ctx.findTickerInMap(sym, globalCcxt[ex]);
          if (tick) {
            const p = tick.last || tick.close || tick.bid;
            if (p) {
              prices[sym] = p;
              prices[symPure] = p;
              break;
            }
          }
        }
      });

      // Передаем дельту изменившихся цен или полный пакет раз в 10 секунд / при подключении
      const deltaPrices: Record<string, number> = {};
      let hasChanges = false;
      const isPeriodicFull = (now - lastPriceSendTime >= 10000);

      for (const [k, v] of Object.entries(prices)) {
        if (forceAll || isPeriodicFull || lastSentPrices[k] !== v) {
          deltaPrices[k] = v;
          hasChanges = true;
        }
      }

      if (hasChanges) {
        lastSentPrices = { ...lastSentPrices, ...prices };
        lastPriceSendTime = now;
        res.write(`data: ${JSON.stringify(deltaPrices)}\n\n`);
      }
    };

    sendPrices(true);

    const onPriceUpdate = () => sendPrices(false);
    ctx.streamEmitter.on('prices_updated', onPriceUpdate);

    // Heartbeat каждые 3 секунды с явным SSE-событием
    const fallbackPing = setInterval(() => {
      try {
        res.write(`event: heartbeat\ndata: {"ts":${Date.now()}}\n\n`);
        res.write(': ping\n\n');
      } catch (err) {
        // сокет закрыт
      }
    }, 3000);

    req.on('close', () => {
      ctx.streamEmitter.off('prices_updated', onPriceUpdate);
      clearInterval(fallbackPing);
    });
  });

  // GET /api/debug/state
  router.get('/debug/state', (req: Request, res: Response) => {
    const globalCcxt = ctx.getGlobalCcxtTickers();
    const signalsCache = ctx.getSignalsCache();
    const weexKeys = Object.keys(globalCcxt).filter(k => k === 'weex');
    const activeExchanges = weexKeys.length > 0 ? weexKeys : ['weex'];
    res.json({
      exchanges: activeExchanges,
      tickerCounts: activeExchanges.map(ex => ({ ex, count: Object.keys(globalCcxt[ex] || {}).length })),
      ohlcvCount: ctx.globalTrueOhlcv ? Object.keys(ctx.globalTrueOhlcv).length : 0,
      signalsCount: signalsCache?.data?.length || 0,
      virtualBalance: ctx.getVirtualBalance(),
      isFetchingTickers: ctx.isFetchingGlobalTickers ? ctx.isFetchingGlobalTickers() : false,
      serverUptime: ctx.serverStartTime ? (Date.now() - ctx.serverStartTime) / 1000 : 0
    });
  });

  // POST /api/sync
  router.post('/sync', (req: Request, res: Response) => {
    if (ctx.updateGlobalTickers) {
      console.log('[API] Manual sync requested');
      ctx.updateGlobalTickers();
    }
    res.json({ success: true, message: 'Sync started' });
  });

  // GET /api/debug/cache
  router.get('/debug/cache', (req: Request, res: Response) => {
    const globalCcxt = ctx.getGlobalCcxtTickers();
    const signalsCache = ctx.getSignalsCache();
    const weexKeys = Object.keys(globalCcxt).filter(k => k === 'weex');
    const activeExchanges = weexKeys.length > 0 ? weexKeys : ['weex'];
    res.json({
      exchanges: activeExchanges,
      counts: activeExchanges.reduce((acc: any, ex: string) => {
        acc[ex] = Object.keys(globalCcxt[ex] || {}).length;
        return acc;
      }, {}),
      historyCount: ctx.historyData ? Object.keys(ctx.historyData).length : 0,
      indicatorsCount: ctx.globalTrueOhlcv ? Object.keys(ctx.globalTrueOhlcv).length : 0,
      signalsCount: signalsCache?.data?.length || 0,
      nonNeutral: signalsCache?.data?.filter((s: any) => s.signal !== 'NEUTRAL').length || 0
    });
  });

  // GET /api/funding-arbitrage/opportunities
  router.get('/funding-arbitrage/opportunities', (req: Request, res: Response) => {
    try {
      const opportunities: any[] = [];
      const fundingRates = ctx.getFundingRates() || {};
      const signalsCache = ctx.getSignalsCache();
      const signals = signalsCache?.data || [];
      const globalCcxt = ctx.getGlobalCcxtTickers() || {};
      const wsTickers = ctx.getWsTickers() || {};
      const weexCcxt = globalCcxt['weex'] || {};
      const weexWs = wsTickers['Weex'] || wsTickers['weex'] || {};

      for (const [symbolKey, rate] of Object.entries(fundingRates)) {
        const fundingRateDecimal = Number(rate);
        if (!Number.isFinite(fundingRateDecimal) || Math.abs(fundingRateDecimal) < 0.0001) continue;

        const cleanSym = cleanSymbol(symbolKey);
        const absRate = Math.abs(fundingRateDecimal);
        const fundingRateApy = Number((absRate * 3 * 365 * 100).toFixed(2));
        const dailyYieldPct = Number((absRate * 3 * 100).toFixed(4));
        const dailyYieldUsd10k = Number(((10000 * dailyYieldPct) / 100).toFixed(2));
        const fundingYield8hPct = Number((absRate * 100).toFixed(4));

        const sig = signals.find((s: any) => cleanSymbol(s.symbol || s.rawSymbol || '') === cleanSym);
        const ccxtTicker = ctx.findTickerInMap(symbolKey, weexCcxt) || ctx.findTickerInMap(cleanSym, weexCcxt);
        const wsTicker = ctx.findTickerInMap(symbolKey, weexWs) || ctx.findTickerInMap(cleanSym, weexWs);
        const price = Number(ccxtTicker?.last || wsTicker?.last || sig?.price || sig?.close || 0);
        if (!Number.isFinite(price) || price <= 0) continue;

        const volume24h = Number(ccxtTicker?.quoteVolume || wsTicker?.quoteVolume || sig?.volume24h || sig?.volume || 0);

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

  // POST /api/funding-arbitrage/execute
  router.post('/funding-arbitrage/execute', async (req: Request, res: Response) => {
    try {
      const { symbol, capital = 1000, leverage = 1, strategyType = 'DIRECTIONAL_FUNDING_SHORT' } = req.body || {};
      if (!symbol || typeof symbol !== 'string') {
        return res.status(400).json({ success: false, error: 'Symbol is required' });
      }

      const cleanSym = cleanSymbol(symbol);
      const fundingRates = ctx.getFundingRates() || {};
      let resolvedRate: number | undefined;
      for (const [k, v] of Object.entries(fundingRates)) {
        if (cleanSymbol(k) === cleanSym && Number.isFinite(Number(v))) {
          resolvedRate = Number(v);
          break;
        }
      }
      if (resolvedRate === undefined) {
        return res.status(400).json({ success: false, error: `Актуальная ставка фандинга для ${cleanSym} не найдена` });
      }

      const globalCcxt = ctx.getGlobalCcxtTickers() || {};
      const wsTickers = ctx.getWsTickers() || {};
      const weexCcxt = globalCcxt['weex'] || {};
      const weexWs = wsTickers['Weex'] || wsTickers['weex'] || {};
      const signalsCache = ctx.getSignalsCache();
      const signals = signalsCache?.data || [];
      const sig = signals.find((s: any) => cleanSymbol(s.symbol || s.rawSymbol || '') === cleanSym);
      const ccxtTicker = ctx.findTickerInMap(symbol, weexCcxt) || ctx.findTickerInMap(cleanSym, weexCcxt);
      const wsTicker = ctx.findTickerInMap(symbol, weexWs) || ctx.findTickerInMap(cleanSym, weexWs);
      const rawEntryPrice = Number(ccxtTicker?.last || wsTicker?.last || sig?.price || sig?.close || 0);

      if (!Number.isFinite(rawEntryPrice) || rawEntryPrice <= 0) {
        return res.status(400).json({ success: false, error: `Актуальная цена WEEX для ${cleanSym} не найдена` });
      }
      const entryPrice = formatPricePrecision(rawEntryPrice);

      const requestedCapital = Number(capital);
      if (!Number.isFinite(requestedCapital) || requestedCapital < 10) {
        return res.status(400).json({ success: false, error: 'Минимальный капитал для фарминга — $10' });
      }

      const virtualBalance = Number(ctx.getVirtualBalance() || 0);
      if (virtualBalance < requestedCapital) {
        return res.status(400).json({
          success: false,
          error: `Недостаточно виртуального баланса: доступно $${virtualBalance.toFixed(2)}, требуется $${requestedCapital.toFixed(2)}`
        });
      }

      const effectiveLeverage = Math.max(1, Math.min(20, Number(leverage) || 1));
      const marginAmount = Number(requestedCapital.toFixed(2));
      const side = strategyType === 'FUNDING_SQUEEZE_LONG' ? 'LONG' : 'SHORT';
      const now = Date.now();
      const tradeId = `FT-${now}-${Math.random().toString(36).substring(2, 6).toUpperCase()}`;

      const newTrade: any = {
        id: tradeId,
        symbol: cleanSym,
        exchange: sig?.exchange || 'weex',
        entryPrice,
        amount: marginAmount,
        initialAmount: marginAmount,
        margin: marginAmount,
        initialMargin: marginAmount,
        leverage: effectiveLeverage,
        side,
        status: 'OPEN',
        openTime: now,
        analysisSource: 'RULE_BASED_FUNDING_CONTEXT',
        history: [{ time: now, type: 'OPEN', price: entryPrice, amount: marginAmount, margin: marginAmount }],
        mode: 'FUNDING_FARM',
        isFundingFarm: true,
        fundingExecutionModel: 'DIRECTIONAL_SINGLE_LEG_VIRTUAL',
        deltaNeutral: false,
        fundingRateHarvest: resolvedRate,
        takeProfit: formatPricePrecision(side === 'LONG' ? entryPrice * 1.05 : entryPrice * 0.95),
        stopLoss: formatPricePrecision(side === 'LONG' ? entryPrice * 0.93 : entryPrice * 1.07),
        userId: OWNER_ID
      };

      if (ctx.commitPaperOpenTx) {
        const tx = await ctx.commitPaperOpenTx({
          tradeId,
          entryIntentId: `funding_open_${tradeId}`,
          correlationId: tradeId,
          margin: marginAmount,
          trade: newTrade
        });
        if (!tx?.success) {
          return res.status(400).json({ success: false, error: tx?.error || 'Не удалось зарезервировать маржу для фарминга' });
        }
        if (ctx.setVirtualBalance) {
          ctx.setVirtualBalance(tx.newBalance);
        }
      } else {
        const nextBalance = Number((virtualBalance - marginAmount).toFixed(2));
        if (ctx.setVirtualBalance) ctx.setVirtualBalance(nextBalance);
        if (ctx.saveBalanceDB) ctx.saveBalanceDB();
      }

      const virtualTrades = ctx.getVirtualTrades();
      if (!virtualTrades.some((t: any) => t.id === tradeId)) {
        virtualTrades.unshift(newTrade);
      }
      if (ctx.saveTradeDB) {
        await ctx.saveTradeDB(newTrade);
      }

      ctx.streamEmitter.emit('trades_updated');

      res.json({
        success: true,
        message: `Виртуальная направленная funding-сделка ${side} по ${cleanSym} открыта ($${marginAmount}); спот-хедж не создавался`,
        executionModel: 'DIRECTIONAL_SINGLE_LEG_VIRTUAL',
        deltaNeutral: false,
        trade: newTrade,
        balance: ctx.getVirtualBalance()
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  return router;
}
