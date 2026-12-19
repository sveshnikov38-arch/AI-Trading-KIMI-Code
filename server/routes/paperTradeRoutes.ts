import express from 'express';
import type { Request, Response, Router } from 'express';
import { DirectionalMemoryAnalyticsService } from '../services/directionalMemoryAnalyticsService.ts';
import { SignalPerformanceAnalyticsService } from '../services/signalPerformanceAnalyticsService.ts';
import { buildStrategyValidationReport } from '../services/strategyValidationAnalytics.ts';
import { buildAgentContributionReport } from '../services/agentContributionAnalytics.ts';
import { getCostModel, getShadowTakerCostModel } from '../services/costModel.ts';
import { isEntryPaused } from '../services/entryGate.ts';
import { evaluateEvidenceGate } from '../services/evidenceGate.ts';
import { resolveEvidenceTrades } from '../services/tradeArchive.ts';
import { formatPricePrecision } from '../utils/pricePrecision.ts';
import { EXIT_LOGIC_VERSION } from '../services/exitPolicy.ts';
import { hasOpenOrUnresolvedRealExposure, normalizeSymbolKey } from '../services/realRiskGuard.ts';
import {
  aggregateRealTradeClosePnl,
  createActualOrEstimatedCloseEventPnl,
  sanitizeActualExecutionEvidence,
  sanitizeEntryExecutionForTrade
} from '../services/actualFillSettlement.ts';

export interface PaperTradeRouterContext {
  getVirtualTrades: () => any[];
  getDecisionBundles?: () => any[];
  getVirtualBalance: () => number;
  setVirtualBalance: (bal: number) => void;
  getStartOfDayBalance: () => number;
  setStartOfDayBalance: (bal: number) => void;
  getStartOfDayRealBalance: () => number;
  setStartOfDayRealBalance: (bal: number) => void;
  getStartOfWeekBalance: () => number;
  setStartOfWeekBalance: (bal: number) => void;
  getIsCircuitBreakerActive: () => boolean;
  setIsCircuitBreakerActive: (active: boolean) => void;
  getLastBtcShockTime: () => number;
  getGlobalSettings: () => any;
  getWsTickers: () => any;
  getGlobalCcxtTickers: () => any;
  getSignalsData: () => any[];
  getModelWeights: () => any;
  getAtomicStoreRevision: () => number;
  saveTradeDB: (trade: any) => Promise<void>;
  saveBalanceDB: () => void;
  normalizeSymbol: (sym: string) => string;
  findTickerInMap: (sym: string, tickersMap: any) => any;
  validatePaperTradeInput: (input: any) => { valid: boolean; error?: string; value?: any };
  acquireExecutionLock: (sym: string) => boolean;
  releaseExecutionLock: (sym: string) => void;
  executeRealOpenOnExchange: (symbol: string, side: string, amount: number, leverage: number, stopLoss?: number, takeProfit?: number, options?: { maxNotionalUsd?: number }) => Promise<any>;
  getUnifiedTradeClosePnl: (side: string, entryPrice: number, closePrice: number, amount: number, leverage: number, costModel?: any) => { pnlUsd: number; feeUsd?: number; slippageUsd?: number; grossPnlUsd?: number; costModelVersion?: number };
  getExchangeLink: (exchange: string, symbol: string) => string;
  getTradingAdvice: (side: string, mode: string) => string;
  getChartImageHtml: (symbol: string) => string;
  sendTelegramMessage: (msg: string) => Promise<any>;
  streamEmitter: { emit: (event: string, ...args: any[]) => boolean };
  log400: (route: string, msg: string) => void;
  getAiKnowledgeBase?: () => any[];
  saveKnowledgeDB?: (rule: any) => Promise<void> | void;
  getGlobalTrueOhlcv?: () => Record<string, any>;
  getApiHealth?: () => Record<string, any>;
  commitPaperOpenTx?: (params: { tradeId: string; entryIntentId: string; correlationId: string; margin: number; trade: any; initialBalanceFallback?: number }) => Promise<any>;
  commitPaperDcaTx?: (params: { tradeId: string; dcaAmount: number; updatedTradeFields?: Record<string, any>; historyEntry?: any; correlationId?: string }) => Promise<any>;
  commitPaperCloseTx?: (params: { tradeId: string; closeEventId: string; correlationId?: string; closeRatio: number; pnl: number; isFullClose: boolean; tradeUpdates?: any; historyEntry?: any }) => Promise<any>;
  canOpenRealEntry?: (nowTs?: number) => { allowed: boolean; reason?: string };
  sizeAndApproveRealTrade?: (params: { marginUsd: number; leverage: number; slDistFrac: number; openRealTrades: any[]; minNotionalUsd?: number; nowTs?: number }) => { approved: boolean; reason?: string; cappedMarginUsd: number; cappedNotionalUsd: number; maxNotionalUsd: number };
}

export function createPaperTradeRouter(ctx: PaperTradeRouterContext): Router {
  const router = express.Router();

  // GET /api/paper-trade
  router.get('/paper-trade', (req: Request, res: Response) => {
    const rawTrades = ctx.getVirtualTrades();
    const seenIds = new Set<string>();
    const deduplicatedTrades = rawTrades.filter(t => {
      if (!t || !t.id) return true;
      if (seenIds.has(t.id)) return false;
      seenIds.add(t.id);
      return true;
    });

    res.json({
      success: true,
      data: deduplicatedTrades,
      balance: ctx.getVirtualBalance(),
      startOfDayBalance: ctx.getStartOfDayBalance(),
      startOfDayRealBalance: ctx.getStartOfDayRealBalance(),
      startOfWeekBalance: ctx.getStartOfWeekBalance(),
      uiStatsResetTimestamp: ctx.getGlobalSettings()?.uiStatsResetTimestamp || 0
    });
  });

  // GET /api/analytics/directional-stats - Раздельная статистика LONG / SHORT и скоринг агентов
  router.get('/analytics/directional-stats', (req: Request, res: Response) => {
    try {
      const trades = ctx.getVirtualTrades();
      const report = DirectionalMemoryAnalyticsService.generateSplitMemoryReport(trades);
      res.json({
        success: true,
        report
      });
    } catch (e: any) {
      res.status(500).json({ success: false, error: e?.message || e });
    }
  });

  // GET /api/analytics/decision-traces - Получение трассировок решений
  router.get('/analytics/decision-traces', (req: Request, res: Response) => {
    try {
      const trades = ctx.getVirtualTrades();
      const traces = trades
        .filter(t => t.decisionTrace)
        .map(t => ({
          tradeId: t.id,
          symbol: t.symbol,
          side: t.side,
          status: t.status,
          pnl: t.pnl,
          openTime: t.openTime,
          decisionTrace: t.decisionTrace
        }));
      res.json({
        success: true,
        traces,
        total: traces.length
      });
    } catch (e: any) {
      res.status(500).json({ success: false, error: e?.message || e });
    }
  });

  // GET /api/analytics/strategy-validation - read-only chronological holdout and walk-forward analytics
  router.get('/analytics/strategy-validation', (req: Request, res: Response) => {
    try {
      const settings = ctx.getGlobalSettings?.() || {};
      const trades = resolveEvidenceTrades(ctx.getVirtualTrades() || [], settings);
      const report = buildStrategyValidationReport(trades);
      res.json({ success: true, report });
    } catch (e: any) {
      res.status(500).json({ success: false, error: e?.message || String(e) });
    }
  });

  // GET /api/analytics/agent-contribution - read-only observed NET and paired ablation analytics
  router.get('/analytics/agent-contribution', (req: Request, res: Response) => {
    try {
      const settings = ctx.getGlobalSettings?.() || {};
      const trades = resolveEvidenceTrades(ctx.getVirtualTrades() || [], settings);
      const bundles = ctx.getDecisionBundles?.() || [];
      const report = buildAgentContributionReport(trades, bundles);
      res.json({ success: true, report });
    } catch (e: any) {
      res.status(500).json({ success: false, error: e?.message || String(e) });
    }
  });

  // GET /api/analytics/signal-performance - Data Collection & Performance Monitoring
  router.get('/analytics/signal-performance', (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'application/json');
    try {
      const trades = ctx.getVirtualTrades() || [];
      const activeSignals = ctx.getSignalsData() || [];
      const rawOrigin = req.query.origin;
      const originParam = typeof rawOrigin === 'string' ? rawOrigin : 'OUT_OF_SAMPLE';
      const validOrigins = ['OUT_OF_SAMPLE', 'ALL', 'HISTORICAL_SEED', 'LIVE_WEEX', 'PAPER_SIM'];
      const originFilter = validOrigins.includes(originParam) ? originParam as any : 'OUT_OF_SAMPLE';
      const settings = ctx.getGlobalSettings ? ctx.getGlobalSettings() : undefined;
      const report = SignalPerformanceAnalyticsService.generatePerformanceReport(trades, activeSignals, originFilter, settings);
      return res.json({
        success: true,
        report
      });
    } catch (e: any) {
      console.error('[ANALYTICS] Error generating performance report:', e);
      return res.status(500).json({ success: false, error: e?.message || String(e) });
    }
  });

  // GET /api/paper-trade/balance
  router.get('/paper-trade/balance', (req: Request, res: Response) => {
    res.json({
      success: true,
      balance: ctx.getVirtualBalance(),
      startOfDayBalance: ctx.getStartOfDayBalance(),
      startOfDayRealBalance: ctx.getStartOfDayRealBalance(),
      startOfWeekBalance: ctx.getStartOfWeekBalance()
    });
  });

  // POST /api/paper-trade/reset-circuit-breaker
  router.post('/paper-trade/reset-circuit-breaker', (req: Request, res: Response) => {
    ctx.setIsCircuitBreakerActive(false);
    const curBal = ctx.getVirtualBalance();
    ctx.setStartOfDayBalance(curBal);
    ctx.setStartOfWeekBalance(curBal);
    ctx.setStartOfDayRealBalance(0);
    ctx.saveBalanceDB();
    console.log(`[CIRCUIT BREAKER] 🟢 MANUALLY RESET by user request. New reference balance: $${curBal.toFixed(2)}`);
    res.json({
      success: true,
      message: 'Торговый предохранитель успешно сброшен!',
      balance: curBal,
      startOfDayBalance: curBal,
      startOfDayRealBalance: 0,
      startOfWeekBalance: curBal,
      isCircuitBreakerActive: false
    });
  });

  // POST /api/paper-trade/balance/topup
  router.post('/paper-trade/balance/topup', (req: Request, res: Response) => {
    const { amount } = req.body;
    if (!amount || amount <= 0) return res.status(400).json({ success: false, error: 'Invalid amount' });
    const newBal = ctx.getVirtualBalance() + amount;
    ctx.setVirtualBalance(newBal);
    ctx.saveBalanceDB();
    res.json({ success: true, balance: newBal });
  });

  // POST /api/paper-trade/balance/update
  router.post('/paper-trade/balance/update', (req: Request, res: Response) => {
    const { amount, closeActiveTrades, resetUiStats } = req.body;
    console.log(`[BALANCE UPDATE] Request received to update virtual balance to $${amount}, closeActiveTrades=${closeActiveTrades}, resetUiStats=${resetUiStats}`);
    if (typeof amount !== 'number' || isNaN(amount) || amount < 0) {
      return res.status(400).json({ success: false, error: 'Invalid balance amount' });
    }

    if (closeActiveTrades) {
      const virtualTrades = ctx.getVirtualTrades();
      const tradesToClose = virtualTrades.filter(t => t.status === 'OPEN' && !t.isReal);
      console.log(`[BALANCE UPDATE] Found ${tradesToClose.length} active virtual trades to close.`);
      const globalCcxt = ctx.getGlobalCcxtTickers() || {};
      const weexTickers = (globalCcxt as any)?.['weex'] || {};

      for (const trade of tradesToClose) {
        const ticker = ctx.findTickerInMap(trade.symbol, weexTickers);
        const tickerPrice = ticker?.last || ticker?.price || ticker?.close || 0;
        let actualClosePrice = tickerPrice;
        
        if (actualClosePrice > 0) {
          trade.closePriceSource = 'TICKER';
        } else {
          actualClosePrice = trade.entryPrice;
          trade.closePriceSource = 'ENTRY_FALLBACK';
        }
        
        trade.isForcedReset = true;
        trade.closeReasonCode = 'FORCED_RESET';
        trade.closeReason = 'FORCED_RESET: Сделка принудительно закрыта при смене виртуального баланса';
        trade.status = 'CLOSED'; 
        trade.closeTime = Date.now(); 
        trade.closePrice = actualClosePrice; 
        trade.feedback = 'BREAKEVEN'; 
        trade.notes = 'Сделка принудительно закрыта при смене виртуального баланса';
        trade.aiEvaluation = 'Авто-закрытие при изменении баланса';
        
        if (!trade.history) trade.history = [];
        trade.history.push({ time: Date.now(), type: 'CLOSE', price: actualClosePrice, amount: trade.amount });

        const costModel = getCostModel(ctx.getGlobalSettings ? ctx.getGlobalSettings() : undefined);
        const takerCostModel = getShadowTakerCostModel(costModel);
        const { pnlUsd, grossPnlUsd, feeUsd, slippageUsd } = ctx.getUnifiedTradeClosePnl(trade.side, trade.entryPrice, actualClosePrice, trade.amount, trade.leverage, costModel);
        const takerRes = ctx.getUnifiedTradeClosePnl(trade.side, trade.entryPrice, actualClosePrice, trade.amount, trade.leverage, takerCostModel);

        trade.pnl = pnlUsd;
        trade.pnlPercent = (trade.pnl / trade.amount) * 100;
        trade.grossPnlUsd = grossPnlUsd;
        trade.feeUsd = feeUsd;
        trade.slippageUsd = slippageUsd;
        trade.costModelVersion = costModel.version || 2;
        trade.netPnlTakerFeeUsd = Number(takerRes.pnlUsd.toFixed(6));
        trade.netPnlTakerFee = trade.amount > 0 ? Number(((takerRes.pnlUsd / trade.amount) * 100).toFixed(4)) : 0;
        (trade as any).outcome = trade.pnlPercent > 0 ? 1 : 0;

        console.log(`[BALANCE UPDATE] Closing trade ID ${trade.id} (${trade.symbol}) at $${actualClosePrice}, PnL: $${pnlUsd.toFixed(2)} (${trade.pnlPercent.toFixed(2)}%)`);
        ctx.saveTradeDB(trade);
      }
    }

    let uiStatsResetTimestamp = 0;
    if (resetUiStats) {
      uiStatsResetTimestamp = Date.now();
      const settings = ctx.getGlobalSettings();
      if (settings) {
        settings.uiStatsResetTimestamp = uiStatsResetTimestamp;
      }
    }

    ctx.setVirtualBalance(amount);
    ctx.setStartOfDayBalance(amount);
    ctx.setStartOfWeekBalance(amount);
    ctx.saveBalanceDB();
    ctx.streamEmitter.emit('signals_updated');
    console.log(`[BALANCE UPDATE] 🟢 MANUALLY UPDATED (closeActiveTrades=${!!closeActiveTrades}, resetUiStats=${!!resetUiStats}) by user request to: $${amount.toFixed(2)}`);
    res.json({
      success: true,
      balance: amount,
      startOfDayBalance: amount,
      startOfWeekBalance: amount,
      uiStatsResetTimestamp: uiStatsResetTimestamp || ctx.getGlobalSettings()?.uiStatsResetTimestamp || 0
    });
  });

  // POST /api/paper-trade/reset-ui-stats (Сброс статистики в UI без удаления сделок из базы)
  router.post('/paper-trade/reset-ui-stats', (req: Request, res: Response) => {
    const { enabled, timestamp } = req.body;
    const settings = ctx.getGlobalSettings();
    let resetTs = 0;
    if (enabled !== false) {
      resetTs = typeof timestamp === 'number' && timestamp > 0 ? timestamp : Date.now();
    }
    if (settings) {
      settings.uiStatsResetTimestamp = resetTs;
    }
    ctx.saveBalanceDB();
    ctx.streamEmitter.emit('signals_updated');
    console.log(`[UI STATS RESET] 📊 uiStatsResetTimestamp updated to ${resetTs} (NO trades deleted, stats filtered in UI only)`);
    res.json({ success: true, uiStatsResetTimestamp: resetTs });
  });

  // POST /api/paper-trade/start-balance
  router.post('/paper-trade/start-balance', (req: Request, res: Response) => {
    const { amount } = req.body;
    if (typeof amount === 'number' && amount >= 0) {
      ctx.setStartOfDayBalance(amount);
      ctx.saveBalanceDB();
      res.json({ success: true, startOfDayBalance: amount });
    } else {
      res.status(400).json({ success: false, error: 'Invalid amount' });
    }
  });

  // POST /api/paper-trade/start-balance-real
  router.post('/paper-trade/start-balance-real', (req: Request, res: Response) => {
    const { amount } = req.body;
    if (typeof amount === 'number' && amount >= 0) {
      ctx.setStartOfDayRealBalance(amount);
      ctx.saveBalanceDB();
      res.json({ success: true, startOfDayRealBalance: amount });
    } else {
      res.status(400).json({ success: false, error: 'Invalid amount' });
    }
  });

  // POST /api/paper-trade/open
  router.post('/paper-trade/open', async (req: Request, res: Response) => {
    let { symbol, exchange, entryPrice, amount, leverage, side, signalAiScore, mode, takeProfit, stopLoss, tpStages, gridOrders, isAutoLearning, isReal } = req.body;
    if (isReal) {
      isAutoLearning = false;
    }
    
    if (ctx.getIsCircuitBreakerActive() && isReal) {
      return res.status(400).json({ success: false, error: 'Внимание: Торговый предохранитель (Circuit Breaker) активирован! Реальная торговля заблокирована до следующего дня.' });
    }

    const isBtcShockLock = (Date.now() - ctx.getLastBtcShockTime()) < (15 * 60 * 1000);
    if (isBtcShockLock && isReal) {
      return res.status(400).json({ success: false, error: 'Торговля приостановлена: зафиксирован резкий импульс BTC (Режим тишины). Входы заблокированы на 15 минут.' });
    }

    // T7.5: Stale data pause applies to new virtual and real entries
    const entryPauseStatus = isEntryPaused(undefined, {
      getGlobalTrueOhlcv: ctx.getGlobalTrueOhlcv,
      getGlobalSettings: () => ctx.getGlobalSettings(),
      getGlobalCcxtTickers: ctx.getGlobalCcxtTickers,
      getApiHealth: ctx.getApiHealth
    });
    if (entryPauseStatus.paused && entryPauseStatus.reason?.startsWith('stale_data')) {
      return res.status(503).json({
        success: false,
        error: `Новые входы приостановлены из-за устаревших рыночных данных: ${entryPauseStatus.reason}`
      });
    }
    
    if (!symbol) {
      ctx.log400('/api/paper-trade/open', 'Missing required field: symbol');
      return res.status(400).json({ success: false, error: 'Missing required fields' });
    }

    const validation = ctx.validatePaperTradeInput({ entryPrice, amount, leverage, side, takeProfit, stopLoss });
    if (!validation.valid) {
      ctx.log400('/api/paper-trade/open', validation.error || 'Validation error');
      return res.status(400).json({ success: false, error: validation.error });
    }

    entryPrice = validation.value.entryPrice;
    amount = validation.value.amount;
    leverage = validation.value.leverage;
    side = validation.value.side;
    if (validation.value.takeProfit !== undefined) takeProfit = validation.value.takeProfit;
    if (validation.value.stopLoss !== undefined) stopLoss = validation.value.stopLoss;

    const normalizedSymbol = ctx.normalizeSymbol(symbol);
    if (!ctx.acquireExecutionLock(normalizedSymbol)) {
       console.warn(`[EXECUTION LOCK] Concurrent order placement blocked for ${normalizedSymbol}`);
       return res.status(429).json({ success: false, error: 'Данный инструмент сейчас обрабатывается другой транзакцией. Пожалуйста, повторите попытку.' });
    }

    try {
      let finalAmount = amount;
      let finalLeverage = leverage;
      let finalGridOrders = gridOrders;

      if (isReal) {
        const guardEnabled = ctx.getGlobalSettings()?.realRiskGuardEnabled !== false;
        if (!guardEnabled) {
          finalAmount = Math.max(20, amount || 0);
          finalLeverage = Math.max(5, leverage || 0);
          if (gridOrders && gridOrders.length > 0 && amount > 0) {
            const scaleRatio = finalAmount / amount;
            finalGridOrders = gridOrders.map((g: any) => ({
              ...g,
              amount: Number((g.amount * scaleRatio).toFixed(1))
            }));
          }
        } else {
          finalAmount = amount || 0;
          finalLeverage = Math.max(1, leverage || 1);
        }
      }

      console.log(`[DEBUG] Attempting to open trade: ${symbol} (${side}), entry: ${entryPrice}, amount: ${finalAmount}`);

      if (!entryPrice || !finalAmount) {
        ctx.log400('/api/paper-trade/open', `Missing fields: sym=${symbol}, entry=${entryPrice}, amt=${finalAmount}`);
        return res.status(400).json({ success: false, error: 'Missing required fields' });
      }
      if (finalAmount <= 0 || finalLeverage <= 0) {
        return res.status(400).json({ success: false, error: 'Invalid margin or leverage value' });
      }

      const requiredMargin = Number(finalAmount.toFixed(2));
      const currentBalance = ctx.getVirtualBalance();
      if (!isAutoLearning && !isReal && requiredMargin > currentBalance) {
        console.log(`[DEBUG] Trade rejected: Insufficient balance. Need margin ${requiredMargin}, have ${currentBalance}`);
        ctx.log400('/api/paper-trade/open', `Insufficient: margin=${requiredMargin}, bal=${currentBalance}`);
        return res.status(400).json({ success: false, error: `Недостаточно средств. Требуемая маржа: $${requiredMargin.toFixed(2)}, ваш баланс: $${currentBalance.toFixed(2)}` });
      }
      
      const virtualTrades = ctx.getVirtualTrades();
      const hasBlockingEntryExposure = (t: any) =>
        t?.status === 'OPEN' || hasOpenOrUnresolvedRealExposure(t);
      const openVirtualTrades = virtualTrades.filter(t => hasBlockingEntryExposure(t) && (t as any).isAutoLearning === isAutoLearning);
      const globalSettings = ctx.getGlobalSettings();

      // Жесткое ограничение: максимум 6 одновременно открытых сделок во всей системе
      const maxPositionsAllowed = Math.min(6, (globalSettings as any)?.maxActivePositionsVirtual ?? 6);
      if (openVirtualTrades.length >= maxPositionsAllowed) {
        console.warn(`[PAPER-TRADE] Rejecting trade for ${symbol}: global open positions limit reached (${openVirtualTrades.length}/${maxPositionsAllowed})`);
        return res.status(400).json({
          success: false,
          error: `Достигнут максимальный лимит одновременно открытых сделок (${openVirtualTrades.length}/${maxPositionsAllowed}). Разрешено не более 6.`
        });
      }

      // Балансировка очередей: максимум 3 сделки в одном направлении (LONG / SHORT) для исключения перекоса
      const requestedSide = (side || 'SHORT').toUpperCase();
      const sameDirectionCount = openVirtualTrades.filter(t => t.side === requestedSide).length;
      const maxSameDirAllowed = Math.min(3, (globalSettings as any)?.maxSameDirectionPositions ?? 3);
      if (sameDirectionCount >= maxSameDirAllowed) {
        console.warn(`[PAPER-TRADE] Rejecting trade for ${symbol}: directional limit reached (${sameDirectionCount}/${maxSameDirAllowed} for ${requestedSide})`);
        return res.status(400).json({
          success: false,
          error: `Достигнут лимит позиций в направлении ${requestedSide} (${sameDirectionCount}/${maxSameDirAllowed}). Не более 3 в одном направлении.`
        });
      }

      const requestedExposureSymbolKey = normalizeSymbolKey(symbol);
      const existingTrade = virtualTrades.find(t => {
         const tNorm = normalizeSymbolKey(t.symbol);
         return hasBlockingEntryExposure(t) && tNorm === requestedExposureSymbolKey && (t as any).isAutoLearning === isAutoLearning;
      });
      if (existingTrade) {
         console.warn(`[PAPER-TRADE] Rejecting duplicate trade for ${normalizedSymbol}. ID: ${existingTrade.id}`);
         return res.status(400).json({ success: false, error: `Сделка по ${symbol} уже открыта` });
      }

      const recentlyClosed = virtualTrades.find(t => {
         const tNorm = ctx.normalizeSymbol(t.symbol);
         return tNorm === normalizedSymbol && t.status === 'CLOSED' && (Date.now() - (t.closeTime || 0) < 120000) && (t as any).isAutoLearning === isAutoLearning;
      });
      if (recentlyClosed && (mode === 'AUTO' || mode === 'SEMI_AUTO')) {
         console.warn(`[PAPER-TRADE] Anti-churn: Rejecting re-opening for ${normalizedSymbol} (too soon)`);
         return res.status(400).json({ success: false, error: `Защита от частых сделок: Подождите 2 минуты перед повторным открытием ${symbol}` });
      }

      const tradeId = `VT-${Date.now()}-${Math.floor(Math.random() * 100000).toString(36).toUpperCase()}`;
      const existingSignal = ctx.getSignalsData().find((s: any) => s.symbol === symbol.replace('/', ''));
      
      let finalEntryPrice = entryPrice;
      let confirmedRealOpen: any;
      if (isReal) {
        if (ctx.canOpenRealEntry) {
          const guardDecision = ctx.canOpenRealEntry();
          if (!guardDecision.allowed) {
            return res.status(403).json({
              success: false,
              error: `Real entry blocked by RealRiskGuard: ${guardDecision.reason || 'locked'}`,
              reason: guardDecision.reason
            });
          }
        }
        // T7.1: Evidence Gate for real trading entries (virtual entries bypass this)
        const evidenceGate = evaluateEvidenceGate(resolveEvidenceTrades(virtualTrades, globalSettings), globalSettings);
        if (!evidenceGate.passed) {
          console.log(`[REAL TRADE ROUTE] Blocked paper-trade isReal open for ${symbol}: ${evidenceGate.reason}`);
          return res.status(403).json({
            success: false,
            error: evidenceGate.reason,
            evidenceGate
          });
        }
        if (evidenceGate.overrideActive) {
          console.warn(`[EVIDENCE GATE OVERRIDE] Proceeding with real open for ${symbol}: ${evidenceGate.reason}`);
        }

        let realMaxNotionalUsd: number | undefined;
        if (globalSettings?.realRiskGuardEnabled !== false && ctx.sizeAndApproveRealTrade) {
          const openRealNow = virtualTrades.filter(hasOpenOrUnresolvedRealExposure);
          const slDistFrac = (entryPrice > 0 && Number(stopLoss) > 0)
            ? Math.abs(Number(stopLoss) - entryPrice) / entryPrice
            : 0.03;
          const sizing = ctx.sizeAndApproveRealTrade({
            marginUsd: finalAmount,
            leverage: finalLeverage,
            slDistFrac,
            openRealTrades: openRealNow
          });
          if (!sizing.approved || finalAmount > sizing.cappedMarginUsd + 0.01) {
            return res.status(403).json({
              success: false,
              reason: !sizing.approved ? sizing.reason : 'real_guard_manual_size_exceeds_limit',
              error: !sizing.approved
                ? `Real entry blocked by RealRiskGuard: ${sizing.reason || 'risk_limit'}`
                : `Manual real order margin $${finalAmount.toFixed(2)} exceeds RealRiskGuard limit $${sizing.cappedMarginUsd.toFixed(2)} (max notional $${sizing.maxNotionalUsd.toFixed(2)})`,
              maxMarginUsd: sizing.cappedMarginUsd,
              maxNotionalUsd: sizing.maxNotionalUsd
            });
          }
          realMaxNotionalUsd = sizing.maxNotionalUsd;
        }

        const config = ctx.getGlobalSettings().exchangeApiConfig;
        if (config && config.isEnabled) {
           console.log(`[REAL MANUAL OPEN] Triggering live position open for ${symbol} on exchange ${exchange}...`);
           const resOpen = await ctx.executeRealOpenOnExchange(
             symbol,
             side || 'SHORT',
             finalAmount,
             finalLeverage,
             stopLoss,
             takeProfit,
             realMaxNotionalUsd !== undefined ? { maxNotionalUsd: realMaxNotionalUsd } : undefined
           );
           if (resOpen && resOpen.success) {
              confirmedRealOpen = resOpen;
              if (resOpen.entryPrice) {
                 finalEntryPrice = resOpen.entryPrice;
              }
           } else {
              return res.status(400).json({ success: false, error: `Не удалось запустить сделку на бирже: ${resOpen.error || 'Ошибка исполнения ордера'}.` });
           }
        } else {
           return res.status(400).json({ success: false, error: 'Выбран режим реального счета, но API биржи выключено или не настроено в настройках!' });
        }
      } else {
         const signalVol = existingSignal?.volatility || 2.0;
         let slippagePercent = Math.min(0.0015, 0.0005 * (1 + Math.max(0, signalVol - 2.0) * 0.15));
         
         let realBookSpread = 0;
         const wsTickers = ctx.getWsTickers();
         for (const exKey of ['Weex']) {
           const t = ctx.findTickerInMap(symbol, wsTickers[exKey]);
           if (t && t.bid > 0 && t.ask > 0) {
             const spread = (t.ask - t.bid) / t.bid;
             if (spread > 0 && spread < 0.005) {
               realBookSpread = spread;
               break;
             }
           }
         }
         
         if (realBookSpread > slippagePercent) {
            slippagePercent = Math.min(0.0035, realBookSpread);
         }
         
         if (side === 'SHORT') {
            finalEntryPrice = formatPricePrecision(finalEntryPrice * (1 - slippagePercent));
         } else {
            finalEntryPrice = formatPricePrecision(finalEntryPrice * (1 + slippagePercent));
         }
      }

      const effectiveSide = (side || 'SHORT').toUpperCase();
      let finalStopLoss = stopLoss;
      const slDistPct = finalEntryPrice > 0 && finalStopLoss > 0
        ? Math.abs(finalStopLoss - finalEntryPrice) / finalEntryPrice
        : 0;
      const isSlWrongSide = (effectiveSide === 'SHORT' && finalStopLoss <= finalEntryPrice) ||
                            (effectiveSide === 'LONG' && finalStopLoss >= finalEntryPrice);
      
      // Structural Stop-Loss Guard:
      // Limits stopLoss to a maximum of 2.2% from entry (matching structuralExitLevels MAX_SL_PCT = 0.022)
      // to guarantee that on 5x-10x leverage the position hits SL instead of the -18% emergency liquidation guard.
      const maxAllowedSlPct = 0.022; // 2.2% max price distance
      const defaultSlPct = 0.015;    // 1.5% fallback
      if (!finalStopLoss || finalStopLoss <= 0 || isSlWrongSide || slDistPct > maxAllowedSlPct) {
        const clampedPct = (slDistPct > maxAllowedSlPct) ? maxAllowedSlPct : defaultSlPct;
        finalStopLoss = effectiveSide === 'SHORT'
          ? formatPricePrecision(finalEntryPrice * (1 + clampedPct))
          : formatPricePrecision(finalEntryPrice * (1 - clampedPct));
        console.log(`[SL STRUCTURAL CLAMP] Corrected stopLoss for ${symbol} (${effectiveSide}) from ${stopLoss} to $${finalStopLoss} (${(clampedPct * 100).toFixed(1)}%)`);
      }

      // 3-Level Staged Take-Profit Ladder (TP1: 1.0% / ratio 0.35, TP2: 2.0% / ratio 0.35, TP3: 3.2% / ratio 1.0)
      let finalTpStages = tpStages;
      if (!finalTpStages || !Array.isArray(finalTpStages) || finalTpStages.length === 0) {
        const dir = effectiveSide === 'SHORT' ? -1 : 1;
        const tp1Price = formatPricePrecision(finalEntryPrice * (1 + dir * 0.010));
        const tp2Price = formatPricePrecision(finalEntryPrice * (1 + dir * 0.020));
        const tp3Price = formatPricePrecision(finalEntryPrice * (1 + dir * 0.032));
        finalTpStages = [
          { targetPrice: tp1Price, targetPercent: 1.0, closeRatio: 0.35, executed: false },
          { targetPrice: tp2Price, targetPercent: 2.0, closeRatio: 0.35, executed: false },
          { targetPrice: tp3Price, targetPercent: 3.2, closeRatio: 1.0, executed: false }
        ];
      }

      let finalTakeProfit = takeProfit;
      if (!finalTakeProfit || finalTakeProfit <= 0) {
        finalTakeProfit = finalTpStages[finalTpStages.length - 1].targetPrice;
      }

      // Safe DCA: If DCA is disabled in settings, clear automatic grid orders
      const isDcaGloballyEnabled = (globalSettings as any)?.isDcaEnabled === true;
      const effectiveGridOrders = isDcaGloballyEnabled ? finalGridOrders : [];

      const newTrade: any = {
        id: tradeId,
        symbol,
        exchange,
        entryPrice: finalEntryPrice,
        amount: finalAmount,
        initialAmount: finalAmount,
        margin: requiredMargin,
        initialMargin: requiredMargin,
        leverage: finalLeverage,
        side: effectiveSide,
        status: 'OPEN',
        openTime: Date.now(),
        signalAiScore: signalAiScore || 0,
        history: [{ time: Date.now(), type: 'OPEN', price: finalEntryPrice, amount: finalAmount, margin: requiredMargin }],
        mode: mode || 'MANUAL',
        takeProfit: finalTakeProfit,
        stopLoss: finalStopLoss,
        tpStages: finalTpStages,
        gridOrders: effectiveGridOrders,
        isReal: isReal || false
      };
      if (isReal && confirmedRealOpen) {
        const exchangeOrderId = typeof confirmedRealOpen.orderId === 'string' && confirmedRealOpen.orderId.trim()
          ? confirmedRealOpen.orderId.trim()
          : undefined;
        if (exchangeOrderId) newTrade.exchangeOrderId = exchangeOrderId;
        const entryExecution = sanitizeActualExecutionEvidence(confirmedRealOpen.entryExecution);
        if (entryExecution && entryExecution.orderId === exchangeOrderId) newTrade.entryExecution = entryExecution;
      }
      newTrade.correlationId = tradeId;
      newTrade.dataOrigin = isReal ? 'LIVE' : (isAutoLearning ? 'PAPER' : 'PAPER');
      newTrade.decisionSource = mode === 'AUTO' ? 'AUTOPILOT_CANONICAL' : 'MANUAL';
      newTrade.strategyId = 'CANONICAL_QUANT_SCALP_V2';
      newTrade.strategyVersion = '2.1.0';
      newTrade.exitLogicVersion = EXIT_LOGIC_VERSION;
      newTrade.stateRevision = ctx.getAtomicStoreRevision();
      if (isAutoLearning) {
        newTrade.isAutoLearning = true;
      }
      if (existingSignal && existingSignal.features) {
         newTrade.features = existingSignal.features;
         newTrade.betaSnapshot = { ...ctx.getModelWeights() };
      }

      if (!isAutoLearning && !isReal) {
        if (ctx.commitPaperOpenTx) {
          const entryIntentId = `manual_open_${tradeId}`;
          const tx = await ctx.commitPaperOpenTx({
            tradeId,
            entryIntentId,
            correlationId: tradeId,
            margin: requiredMargin,
            trade: newTrade,
            initialBalanceFallback: ctx.getVirtualBalance()
          });
          if (!tx || !tx.success) {
            return res.status(400).json({
              success: false,
              error: tx?.error || `Недостаточно средств. Требуемая маржа: $${requiredMargin.toFixed(2)}, ваш баланс: $${ctx.getVirtualBalance().toFixed(2)}`
            });
          }
          ctx.setVirtualBalance(tx.newBalance);
          newTrade.stateRevision = tx.stateRevision;
        } else {
          const updatedBalance = Number((ctx.getVirtualBalance() - requiredMargin).toFixed(2));
          ctx.setVirtualBalance(updatedBalance);
          ctx.saveBalanceDB();
        }
      }

      virtualTrades.push(newTrade);
      await ctx.saveTradeDB(newTrade);
      console.log(`[PAPER-TRADE] Opened trade ${tradeId} for ${symbol}`);
      res.json({ success: true, data: newTrade, balance: ctx.getVirtualBalance() });
      
      setTimeout(() => {
        if (mode === 'AUTO' && isReal) {
          const exLink = ctx.getExchangeLink(exchange, symbol);
          const advice = ctx.getTradingAdvice(side || 'SHORT', 'Auto-Pilot');
          const chart = ctx.getChartImageHtml(symbol);
          ctx.sendTelegramMessage(`${chart}🤖 <b>Auto-Pilot: Opened Trade</b>\n\nSymbol: ${symbol}\nSide: ${side || 'SHORT'}\nEntry: $${entryPrice}\nMargin: $${amount}\nLeverage: ${leverage || 1}x\n\n🔗 <a href="${exLink}">Перейти к сделке</a>\n\n${advice}`);
        }
        ctx.streamEmitter.emit('signals_updated');
      }, 100);

    } finally {
      ctx.releaseExecutionLock(normalizedSymbol);
    }
  });

  // POST /api/paper-trade/close (router is mounted at /api)
  router.post('/paper-trade/close', async (req: Request, res: Response) => {
    await handleTradeClose(req, res, ctx);
  });

  // POST /api/paper-trade/mode
  router.post('/paper-trade/mode', (req: Request, res: Response) => {
    const { id, mode } = req.body;
    const virtualTrades = ctx.getVirtualTrades();
    const trade = virtualTrades.find(t => t.id === id);
    if (!trade) return res.status(404).json({ success: false, error: 'Trade not found' });
    trade.mode = mode;
    ctx.saveTradeDB(trade);
    res.json({ success: true, data: trade });
  });

  // POST /api/paper-trade/leverage
  router.post('/paper-trade/leverage', (req: Request, res: Response) => {
    const { id, leverage } = req.body;
    const virtualTrades = ctx.getVirtualTrades();
    const trade = virtualTrades.find(t => t.id === id);
    if (!trade) return res.status(404).json({ success: false, error: 'Trade not found' });
    if (trade.status === 'CLOSED') return res.status(400).json({ success: false, error: 'Trade already closed' });
    trade.leverage = leverage;
    ctx.saveTradeDB(trade);
    ctx.streamEmitter.emit('signals_updated');
    res.json({ success: true, data: trade });
  });

  // POST /api/paper-trade/average
  router.post('/paper-trade/average', async (req: Request, res: Response) => {
    const { id, price, amount, isGrid } = req.body;
    const virtualTrades = ctx.getVirtualTrades();
    const trade = virtualTrades.find(t => t.id === id);
    if (!trade) return res.status(404).json({ success: false, error: 'Trade not found' });
    if (trade.status === 'CLOSED') return res.status(400).json({ success: false, error: 'Trade already closed' });
    
    const finalPrice = price || 0;
    if (finalPrice <= 0) {
      ctx.log400('/api/paper-trade/average', `Invalid price for ${trade.symbol}: ${price}`);
      return res.status(400).json({ success: false, error: 'Invalid average price' });
    }

    if (!amount || amount <= 0) {
      ctx.log400('/api/paper-trade/average', `Invalid amount for ${trade.symbol}: ${amount}`);
      return res.status(400).json({ success: false, error: 'Invalid average amount' });
    }

    const requiredDcaMargin = Number(Number(amount).toFixed(2));
    const curBal = ctx.getVirtualBalance();
    if (!(trade as any).isAutoLearning && !trade.isReal && requiredDcaMargin > curBal) {
      return res.status(400).json({ success: false, error: `Недостаточно средств. Требуемая маржа: $${requiredDcaMargin.toFixed(2)}, ваш баланс: $${curBal.toFixed(2)}` });
    }

    const oldAmount = Number(trade.amount || 0);
    if (!trade.initialAmount) trade.initialAmount = oldAmount;
    if (!trade.initialMargin) trade.initialMargin = Number((trade.margin ?? oldAmount).toFixed(2));

    const currentCoins = trade.entryPrice > 0 ? (oldAmount / trade.entryPrice) : 0;
    const newCoins = requiredDcaMargin / finalPrice;
    const totalMargin = Number((oldAmount + requiredDcaMargin).toFixed(2));
    const totalCoins = currentCoins + newCoins;
    const nextEntryPrice = totalCoins > 0 ? formatPricePrecision(totalMargin / totalCoins) : trade.entryPrice;
    const nextMargin = Number(((trade.margin ?? oldAmount) + requiredDcaMargin).toFixed(2));
    const dcaHistoryEntry = { time: Date.now(), type: 'AVERAGE', price: finalPrice, amount: requiredDcaMargin, margin: requiredDcaMargin };

    if (!(trade as any).isAutoLearning && !trade.isReal && ctx.commitPaperDcaTx) {
      const tx = await ctx.commitPaperDcaTx({
        tradeId: trade.id,
        dcaAmount: requiredDcaMargin,
        correlationId: trade.correlationId,
        historyEntry: dcaHistoryEntry,
        updatedTradeFields: {
          entryPrice: nextEntryPrice,
          amount: totalMargin,
          margin: nextMargin,
          initialAmount: trade.initialAmount,
          initialMargin: trade.initialMargin
        }
      });
      if (!tx || !tx.success) {
        return res.status(400).json({ success: false, error: tx?.error || 'Insufficient virtual balance for DCA' });
      }
      ctx.setVirtualBalance(tx.newBalance);
    } else if (!(trade as any).isAutoLearning && !trade.isReal) {
      ctx.setVirtualBalance(Number((curBal - requiredDcaMargin).toFixed(2)));
      ctx.saveBalanceDB();
    }

    trade.entryPrice = nextEntryPrice;
    trade.amount = totalMargin;
    trade.margin = nextMargin;
    if (!trade.history) trade.history = [];
    trade.history.push(dcaHistoryEntry);
    if (isGrid && trade.gridOrders) {
      const pendingGrid = trade.gridOrders.find((g: any) => !g.executed && ((trade.side === 'SHORT' && finalPrice >= g.price) || (trade.side === 'LONG' && finalPrice <= g.price)));
      if (pendingGrid) pendingGrid.executed = true;
      if (trade.isReal) {
        ctx.sendTelegramMessage(`🤖 <b>AI Manager: Executed DCA</b>\n\nSymbol: ${trade.symbol}\nPrice: $${finalPrice}\nAmount: $${requiredDcaMargin}`);
      }
    }
    await ctx.saveTradeDB(trade);
    res.json({ success: true, data: trade, balance: ctx.getVirtualBalance() });
  });

  return router;
}

async function handleTradeClose(req: Request, res: Response, ctx: PaperTradeRouterContext) {
  const { id, closePrice, feedback, notes, aiEvaluation } = req.body;
  
  if (!id) {
    ctx.log400('/api/paper-trade/close', 'Missing trade ID');
    return res.status(400).json({ success: false, error: 'Missing trade ID' });
  }

  const virtualTrades = ctx.getVirtualTrades();
  const trade = virtualTrades.find(t => t.id === id);
  if (!trade) return res.status(404).json({ success: false, error: 'Trade not found' });
  
  if (trade.status === 'CLOSED') {
    if (aiEvaluation) {
      trade.aiEvaluation = aiEvaluation;
      ctx.saveTradeDB(trade);
      ctx.streamEmitter.emit('signals_updated');
      return res.json({ success: true, data: trade, balance: ctx.getVirtualBalance() });
    }
    ctx.log400('/api/paper-trade/close', `Trade already closed: ${id}`);
    return res.status(400).json({ success: false, error: 'Trade already closed' });
  }

  const confirmedRealClose = Boolean(
    trade.isReal && trade.status === 'OPEN' && trade.closeState === 'CONFIRMED_FULL_CLOSE' &&
    typeof trade.closeOrderId === 'string' && trade.closeOrderId.trim() &&
    typeof trade.closePrice === 'number' && Number.isFinite(trade.closePrice) && trade.closePrice > 0 &&
    trade.closePriceSource === 'ACTUAL_FILL' &&
    typeof trade.filledContracts === 'number' && Number.isFinite(trade.filledContracts) && trade.filledContracts > 0 &&
    trade.remainingContracts === 0 && trade.closeNeedsReconciliation !== true
  );
  if (trade.isReal && !confirmedRealClose) {
    return res.status(409).json({
      success: false,
      error: 'Реальная сделка не имеет подтверждённого полного закрытия WEEX. Локальный CLOSED и PnL не созданы.',
      code: trade.closeState === 'OPEN_UNKNOWN' || trade.closeState === 'PENDING'
        ? 'CLOSE_RECONCILIATION_REQUIRED'
        : 'REAL_CLOSE_CONFIRMATION_REQUIRED',
      needsReconciliation: trade.closeState === 'OPEN_UNKNOWN' || trade.closeState === 'PENDING'
    });
  }

  const requestedClosePrice = Number(closePrice);
  let actualClosePrice = confirmedRealClose
    ? trade.closePrice
    : Number.isFinite(requestedClosePrice) && requestedClosePrice > 0
      ? requestedClosePrice
      : 0;
  let resolvedFromTicker = false;

  if (actualClosePrice <= 0) {
    const globalCcxt = ctx.getGlobalCcxtTickers() || {};
    const weexTickers = (globalCcxt as any)?.['weex'] || {};
    const ticker = ctx.findTickerInMap(trade.symbol, weexTickers);
    const fallbackPrice = Number(ticker?.last || ticker?.price || ticker?.close || 0);
    const tickerTimestamp = Number(ticker?.timestamp);
    const stalePriceGuardMs = Number(ctx.getGlobalSettings()?.stalePriceGuardMs ?? 60000);
    const tickerAgeMs = Date.now() - tickerTimestamp;
    const hasFreshTimestamp = Number.isFinite(tickerTimestamp) && tickerTimestamp > 0 &&
      tickerAgeMs >= -5000 && (stalePriceGuardMs <= 0 || tickerAgeMs <= stalePriceGuardMs);

    if (Number.isFinite(fallbackPrice) && fallbackPrice > 0 && hasFreshTimestamp) {
      actualClosePrice = fallbackPrice;
      resolvedFromTicker = true;
    } else {
      ctx.log400('/api/paper-trade/close', `No fresh WEEX close price for ${trade.symbol}; trade left OPEN`);
      return res.status(503).json({
        success: false,
        error: 'Нет актуальной серверной котировки WEEX. Сделка не закрыта, финансовый результат не изменён. Повторите после восстановления ценового канала.'
      });
    }
  }
  
  if (trade.isReal) sanitizeEntryExecutionForTrade(trade);
  trade.status = 'CLOSED';
  trade.closeTime = confirmedRealClose && typeof trade.closeConfirmedAt === 'number' && trade.closeConfirmedAt > 0
    ? trade.closeConfirmedAt
    : Date.now();
  trade.closePrice = actualClosePrice;
  trade.closePriceSource = confirmedRealClose ? 'ACTUAL_FILL' : resolvedFromTicker ? 'TICKER' : 'CLIENT_PROVIDED';
  trade.closeReasonCode = 'MANUAL';
  trade.closeReason = notes || 'Ручное закрытие пользователем';
  trade.closedBy = 'USER';
  trade.manualCloseRequested = true;
  trade.feedback = confirmedRealClose ? undefined : feedback;
  trade.notes = notes;
  
  if (aiEvaluation) trade.aiEvaluation = aiEvaluation;
  if (!trade.history) trade.history = [];
  const hadPriorCreditedPartials = trade.history.some((h: any) => h.type === 'CLOSE' && h.creditedOnPartial);

  const costModel = getCostModel(ctx.getGlobalSettings ? ctx.getGlobalSettings() : undefined);
  const takerCostModel = getShadowTakerCostModel(costModel);
  const finalSliceRes = ctx.getUnifiedTradeClosePnl(trade.side, trade.entryPrice, actualClosePrice, trade.amount, trade.leverage, costModel);
  const finalEventPnl = trade.isReal
    ? createActualOrEstimatedCloseEventPnl({
        side: trade.side,
        entryPrice: trade.entryPrice,
        closePrice: actualClosePrice,
        closedAmount: trade.amount,
        leverage: trade.leverage,
        closedContracts: trade.filledContracts,
        entryExecution: trade.entryExecution,
        closeExecution: trade.closeExecution,
        estimate: () => finalSliceRes
      })
    : { realizedPnlUsd: finalSliceRes.pnlUsd };

  trade.history.push({
    time: trade.closeTime,
    type: 'CLOSE',
    price: actualClosePrice,
    amount: trade.amount,
    ...finalEventPnl
  });

  let totalPnlUsd = 0;
  let totalGrossPnlUsd = 0;
  let totalFeeUsd = 0;
  let totalSlippageUsd = 0;
  let totalTakerPnlUsd = 0;
  const initialTradeAmount = trade.initialAmount || trade.amount;
  if (!trade.initialAmount) {
    trade.initialAmount = initialTradeAmount;
  }

  if (trade.isReal) {
    aggregateRealTradeClosePnl(trade, h =>
      ctx.getUnifiedTradeClosePnl(trade.side, trade.entryPrice, h.price, h.amount, trade.leverage, costModel)
    );
    totalPnlUsd = trade.pnl;
    totalGrossPnlUsd = trade.grossPnlUsd;
    totalFeeUsd = trade.feeUsd;
    totalSlippageUsd = trade.slippageUsd;
  }
  for (const h of trade.history) {
    if (h.type === 'CLOSE') {
      if (!trade.isReal) {
        const sliceRes = ctx.getUnifiedTradeClosePnl(trade.side, trade.entryPrice, h.price, h.amount, trade.leverage, costModel);
        totalPnlUsd += sliceRes.pnlUsd;
        totalGrossPnlUsd += (sliceRes.grossPnlUsd ?? 0);
        totalFeeUsd += (sliceRes.feeUsd ?? 0);
        totalSlippageUsd += (sliceRes.slippageUsd ?? 0);
      }
      const takerSliceRes = ctx.getUnifiedTradeClosePnl(trade.side, trade.entryPrice, h.price, h.amount, trade.leverage, takerCostModel);
      totalTakerPnlUsd += takerSliceRes.pnlUsd;
    }
  }

  trade.pnl = totalPnlUsd;
  trade.pnlPercent = initialTradeAmount > 0 ? (trade.pnl / initialTradeAmount) * 100 : 0;
  trade.grossPnlUsd = totalGrossPnlUsd;
  trade.feeUsd = totalFeeUsd;
  trade.slippageUsd = totalSlippageUsd;
  trade.costModelVersion = costModel.version || 2;
  trade.netPnlTakerFeeUsd = Number(totalTakerPnlUsd.toFixed(6));
  trade.netPnlTakerFee = initialTradeAmount > 0 ? Number(((totalTakerPnlUsd / initialTradeAmount) * 100).toFixed(4)) : 0;
  (trade as any).outcome = trade.pnlPercent > 0 ? 1 : 0;
  if (!trade.notes) {
    trade.notes = trade.pnl > 0
      ? `Закрыто в плюс: +${trade.pnl.toFixed(2)}$`
      : trade.pnl < 0
        ? `Закрыто в минус: ${trade.pnl.toFixed(2)}$`
        : 'Сделка закрыта в ноль.';
  }
  if (!trade.feedback) {
    trade.feedback = trade.pnl > 0 ? 'SUCCESS' : trade.pnl < 0 ? 'FAILED' : 'BREAKEVEN';
  }

  if (!(trade as any).isAutoLearning && !trade.isReal) {
    const remainingMargin = Number(((trade as any).margin ?? trade.amount ?? 0).toFixed(2));
    const pnlToCredit = hadPriorCreditedPartials ? finalSliceRes.pnlUsd : totalPnlUsd;
    if (ctx.commitPaperCloseTx) {
      const tx = await ctx.commitPaperCloseTx({
        tradeId: trade.id,
        closeEventId: `MANUAL_CLOSE_${trade.id}`,
        correlationId: trade.correlationId,
        closeRatio: 1.0,
        pnl: pnlToCredit,
        isFullClose: true,
        tradeUpdates: {
          status: 'CLOSED',
          closeTime: trade.closeTime,
          closePrice: actualClosePrice,
          pnl: trade.pnl,
          pnlPercent: trade.pnlPercent,
          closeReason: notes || 'Manual close',
          notes: trade.notes,
          history: trade.history
        },
        historyEntry: trade
      });
      if (tx && tx.success) {
        ctx.setVirtualBalance(tx.newBalance);
      } else {
        const newBal = Number((ctx.getVirtualBalance() + remainingMargin + pnlToCredit).toFixed(2));
        ctx.setVirtualBalance(newBal);
        ctx.saveBalanceDB();
      }
    } else {
      const newBal = Number((ctx.getVirtualBalance() + remainingMargin + pnlToCredit).toFixed(2));
      ctx.setVirtualBalance(newBal);
      ctx.saveBalanceDB();
    }
  }
  
  // Update Knowledge Base Statistics on manual trade closure
  const ruleList = trade.matchedRules || trade.matchedRuleIds || [];
  if (ruleList.length > 0 && ctx.getAiKnowledgeBase) {
    const aiKnowledgeBase = ctx.getAiKnowledgeBase();
    for (const ruleId of ruleList) {
      const rule = aiKnowledgeBase.find((r: any) => r.id === ruleId);
      if (rule) {
        const count = rule.usageCount || 0;
        const rate = rule.successRate ?? 0.5;
        const outcome = trade.pnlPercent > 0 ? 1 : 0;
        rule.usageCount = count + 1;
        rule.successRate = ((rate * count) + outcome) / (count + 1);
        if (outcome === 1) rule.impact = Math.min(100, (rule.impact || 0) + 1);
        else rule.impact = Math.max(-100, (rule.impact || 0) - 2);
        if (ctx.saveKnowledgeDB) ctx.saveKnowledgeDB(rule);
      }
    }
  }

  await ctx.saveTradeDB(trade);
  if (notes && notes.includes('Auto-closed') && trade.isReal) {
    ctx.sendTelegramMessage(`🤖 <b>AI Manager: Closed Trade</b>\n\nSymbol: ${trade.symbol}\nSide: ${trade.side}\nExit: $${closePrice}\nPnL: ${trade.pnl > 0 ? '+' : ''}${trade.pnl?.toFixed(2)} USDT\nReason: ${notes}`);
  }
  ctx.streamEmitter.emit('signals_updated');
  res.json({ success: true, data: trade, balance: ctx.getVirtualBalance() });
}
