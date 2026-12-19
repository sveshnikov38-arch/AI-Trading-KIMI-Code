import express from 'express';
import type { Request, Response, Router } from 'express';
import { Type } from '@google/genai';
import { RSI } from 'technicalindicators';
import ccxt, { Exchange } from 'ccxt';
import { MarketDataHubService, ensureExchangeMarket } from '../services/marketDataHubService.ts';
import { isWeexApiSupported } from '../data/defaultStrategyKnowledge.ts';
import { DEFAULT_EXCHANGE, normalizeExchangeId } from '../services/activeExchange.ts';
import { evaluateStrategySignal } from '../services/strategyEngine.ts';
import { getCostModel, roundTripCostPct } from '../services/costModel.ts';
import { DEFAULT_AI_MODEL } from '../config/aiModels.ts';
import { isKnowledgeRuleActive } from '../../src/lib/knowledgeRuleLifecycle.ts';
import { runProductionPathBacktest } from '../services/productionPathBacktest.ts';

function formatPricePrecision(p: number): number {
  if (!isFinite(p) || p <= 0) return 0;
  const dec = p >= 100 ? 2 : p >= 1 ? 4 : p >= 0.01 ? 5 : p >= 0.0001 ? 6 : 8;
  return Number(p.toFixed(dec));
}

function formatPriceStr(p: number): string {
  if (!isFinite(p) || p <= 0) return '0';
  const dec = p >= 100 ? 2 : p >= 1 ? 4 : p >= 0.01 ? 5 : p >= 0.0001 ? 6 : 8;
  return p.toFixed(dec);
}

export interface AiRoutesContext {
  getGlobalSettings: () => any;
  getVirtualTrades: () => any[];
  getKnowledgeBase: () => any[];
  getSocialSentiment: () => any;
  getSignalsCache: () => any;
  runAiGeneration: (params: any) => Promise<any>;
  getSentinelShieldPrompt: (btc24: string, btc15: string, regime: string, health: number, fundingLimit: number, maxVol: number, sentiment: string) => string;
  getCommitteePrompt: (rules: string, dataStr: string) => string;
  getPositionManagerPrompt: (...args: any[]) => string;
  getSignalAnalysisPrompt: (signalJson: string, rules: string) => string;
  getTradeEvaluationPrompt: (...args: any[]) => string;
  getRuleTesterPrompt: (rule: string, symbol: string, side: string, entryPrice: number) => string;
  safeJsonParse: (json: string, fallback: any) => any;
  runDeterministicQuantCommitteeFallback: (data: any[]) => any;
  getBlacklistedPatterns: () => any;
  evaluateExitPolicy: (tradeSnapshot: any, marketSnapshot: any) => any;
  executePaperTradeCloseTransaction: (dbStore: any, params: any) => Promise<any>;
  dbAtomicStore: any;
  saveTradeDB: (trade: any, isUpdate?: boolean) => void;
  saveBalanceDB: () => void;
  sendTelegramMessage: (msg: string) => void;
  setRealTradeSlTpOnExchange: (symbol: string, side: string, stopLoss?: number, takeProfit?: number) => Promise<boolean>;
  logStructured: (...args: any[]) => void;
  streamEmitter: { emit: (event: string, ...args: any[]) => boolean };
  getVirtualBalance: () => number;
  setVirtualBalance: (val: number) => void;
  DEFAULT_BASELINE_EXPERT_INSTRUCTIONS: string;
  getPendingAiTasks: () => Map<string, any>;
  getCachedMarketNews: () => { text: string; timestamp: number } | null;
  setCachedMarketNews: (news: { text: string; timestamp: number } | null) => void;
  getOhlcvCache: () => Record<string, { data: any[]; timestamp: number }>;
  getPendingChartRequests: () => Record<string, Promise<any>>;
  getCcxtExchanges: () => Record<string, any>;
  getRestBlockedExchanges: () => Set<string>;
  formatFuturesSymbol: (sym: string, ex: string) => string;
  isWeexApiSupported?: (sym: string) => boolean;
  getGlobalRawOHLCV?: () => Record<string, Record<string, any[][]>>;
  getGlobalTrueOHLCV?: () => Record<string, any>;
  getCachedDB?: () => any;
  requestDBSave?: () => Promise<void> | void;
}

export function createAiRoutes(ctx: AiRoutesContext): Router {
  const router = express.Router();

  const isTestOrOffline = process.env.VITEST === 'true' || process.env.NODE_ENV === 'test' || process.env.TEST_MODE === '1' || process.env.OFFLINE_MODE === '1';

  // High-performance isolated CCXT clients for chart requests (disabled in test/offline mode)
  const chartCcxtClients: Record<string, Exchange> = isTestOrOffline
    ? {}
    : {
        weex: new ccxt.weex({ enableRateLimit: false, timeout: 5000, headers: MarketDataHubService.WEEX_HEADERS })
      };

  // GET /api/settings/default-instructions
  router.get('/settings/default-instructions', (req: Request, res: Response) => {
    res.json({ success: true, instructions: ctx.DEFAULT_BASELINE_EXPERT_INSTRUCTIONS });
  });

  // Канонический GET /api/debug-env объявлен в server/routes/systemRoutes.ts.


  // GET /api/market/news
  router.get('/market/news', async (req: Request, res: Response) => {
    const forceRefresh = req.query.refresh === 'true';
    const now = Date.now();
    const cached = ctx.getCachedMarketNews();

    if (cached && (now - cached.timestamp < 15 * 60 * 1000) && !forceRefresh) {
      return res.json({ success: true, text: cached.text, timestamp: cached.timestamp, fromCache: true });
    }

    try {
      const sentimentSnapshot = ctx.getSocialSentiment() || {};
      const signalsCache = ctx.getSignalsCache();
      const btc24 = signalsCache?.btcTrend24h || 0.0;
      const btc15 = signalsCache?.btcTrend15m || 0.0;
      const regime = signalsCache?.marketRegime || 'FLAT';
      const health = signalsCache?.marketHealth || 50;
      const globalSettings = ctx.getGlobalSettings();

      const sentimentDetails = Object.entries(sentimentSnapshot)
        .map(([sym, data]: [string, any]) => {
          return `- **${sym}**: Сентимент: ${data.score}/100, Упоминаний: ${data.mentions}, Тренд: ${data.trend || 'NEUTRAL'}`;
        })
        .slice(0, 15)
        .join('\n');

      const btc24Formatted = btc24.toFixed(2);
      const btc15Formatted = btc15.toFixed(2);
      const sentimentDetailsFormatted = sentimentDetails || "Данные сентимента отсутствуют";

      const systemPrompt = ctx.getSentinelShieldPrompt(
        btc24Formatted,
        btc15Formatted,
        regime,
        health,
        globalSettings.fundingShieldLimit,
        globalSettings.maxVolatilityLimit,
        sentimentDetailsFormatted
      );

      const response = await ctx.runAiGeneration({
        priority: 1,
        model: DEFAULT_AI_MODEL,
        contents: [
          { role: 'system', parts: [{ text: systemPrompt }] },
          { role: 'user', parts: [{ text: "Сгенерируй актуальный крипто-бюллетень Sentinel Shield в формате Markdown на русском языке." }] }
        ]
      });

      const newsText = response?.text || "Ошибка генерации бюллетеня Sentinel Shield. Попробуйте обновить позже.";
      ctx.setCachedMarketNews({
        text: newsText,
        timestamp: now
      });

      res.json({ success: true, text: newsText, timestamp: now, fromCache: false });
    } catch (err: any) {
      console.error(`[NEWS] Error generating market bulletin:`, err);
      res.status(500).json({ success: false, error: err.message, fallbackText: "Не удалось получить свежие новости от Sentinel Shield. Попробуйте обновить." });
    }
  });

  // GET /api/ai-tasks/pending
  router.get('/ai-tasks/pending', (req: Request, res: Response) => {
    const globalSettings = ctx.getGlobalSettings ? ctx.getGlobalSettings() : {};
    if (!globalSettings?.allowBrowserAiPoller) {
      return res.json({ success: true, tasks: [] });
    }

    const now = Date.now();
    const tasksToSend: any[] = [];
    const pendingAiTasks = ctx.getPendingAiTasks();

    for (const [id, task] of pendingAiTasks.entries()) {
      if (task.status === 'pending' || (task.status === 'processing' && task.processedAt && (now - task.processedAt > 60000))) {
        task.status = 'processing';
        task.processedAt = now;
        tasksToSend.push({ id, params: task.params });

        if (tasksToSend.length >= 2) break;
      }
    }

    res.json({ success: true, tasks: tasksToSend });
  });

  // POST /api/ai-tasks/complete
  router.post('/ai-tasks/complete', (req: Request, res: Response) => {
    const { id, result, error } = req.body;
    if (!id || typeof id !== 'string') {
      return res.status(400).json({ success: false, error: 'Invalid or missing task id' });
    }

    const pendingAiTasks = ctx.getPendingAiTasks();
    const task = pendingAiTasks.get(id);
    if (!task) {
      return res.status(404).json({ success: false, error: 'Task not found or already completed' });
    }

    // Удаляем из списка ожидающих перед обработкой, исключая повторное решение
    pendingAiTasks.delete(id);

    if (error) {
      task.reject(new Error(String(error)));
      return res.json({ success: true });
    }

    // Валидация размера полезной нагрузки (макс. 200 КБ)
    const resultStr = typeof result === 'string' ? result : JSON.stringify(result ?? '');
    if (Buffer.byteLength(resultStr, 'utf8') > 200 * 1024) {
      task.reject(new Error('Payload exceeds 200 KB limit'));
      return res.status(400).json({ success: false, error: 'Result payload exceeds 200 KB limit' });
    }

    // Для задач, ожидающих JSON, проверяем валидность синтаксиса
    const isJsonExpected = task.params?.config?.responseMimeType === 'application/json' ||
                           (task.params?.contents && JSON.stringify(task.params.contents).includes('JSON'));
    if (isJsonExpected && result) {
      const textToParse = typeof result === 'string' ? result : (result.text || JSON.stringify(result));
      let isValidJson = false;
      try {
        JSON.parse(textToParse);
        isValidJson = true;
      } catch {
        isValidJson = false;
      }
      if (!isValidJson) {
        task.reject(new Error('Task expected valid JSON but received non-JSON payload'));
        return res.status(400).json({ success: false, error: 'Invalid JSON result payload' });
      }
    }

    task.resolve(result);
    return res.json({ success: true });
  });

  // GET /api/patterns/blacklist
  router.get('/patterns/blacklist', (req: Request, res: Response) => {
    try {
      const blacklist = ctx.getBlacklistedPatterns();
      res.json({ success: true, blacklist, patterns: Object.keys(blacklist) });
    } catch (err: any) {
      res.status(500).json({ success: false, error: 'Failed to retrieve pattern blacklist' });
    }
  });

  // POST /api/ai-run-scanner
  router.post('/ai-run-scanner', async (req: Request, res: Response) => {
    const { data } = req.body;
    if (!Array.isArray(data) || data.length === 0) {
      return res.json({ success: true, result: [] });
    }

    try {
      if (process.env.OFFLINE_MODE === '1' || !process.env.GEMINI_API_KEY) {
        const fallbackResults = ctx.runDeterministicQuantCommitteeFallback(data);
        return res.json({ success: true, result: fallbackResults, fallback: true });
      }

      const kb = ctx.getKnowledgeBase();
      const rules = kb.filter(isKnowledgeRuleActive).map(r => r.text).join('\n');
      const prompt = ctx.getCommitteePrompt(rules, JSON.stringify(data));
      const response = await ctx.runAiGeneration({
        priority: 1,
        model: DEFAULT_AI_MODEL,
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        config: {
          responseMimeType: 'application/json'
        }
      });

      if (!(response as any)?.isFallback) {
        const parsed = ctx.safeJsonParse(response.text, null);
        if (Array.isArray(parsed) && parsed.length > 0) {
          if (ctx.getCachedDB) {
            try {
              const dbData = ctx.getCachedDB();
              if (dbData && typeof dbData === 'object') {
                if (!Array.isArray(dbData.aiCommitteeHistory)) {
                  dbData.aiCommitteeHistory = [];
                }
                const nowTs = Date.now();
                for (const item of parsed) {
                  if (!item || typeof item !== 'object') continue;
                  dbData.aiCommitteeHistory.push({
                    timestamp: nowTs,
                    symbol: item.symbol || '',
                    bullDecision: item.bullDecision || 'NEUTRAL',
                    bearDecision: item.bearDecision || 'NEUTRAL',
                    judgeDecision: item.judgeDecision || 'NEUTRAL',
                    aiScore: typeof item.aiScore === 'number' ? item.aiScore : Number(item.aiScore || 0)
                  });
                }
                if (dbData.aiCommitteeHistory.length > 500) {
                  dbData.aiCommitteeHistory = dbData.aiCommitteeHistory.slice(-500);
                }
                if (ctx.requestDBSave) {
                  await ctx.requestDBSave();
                }
              }
            } catch (histErr) {
              console.warn('[AI-COMMITTEE-HISTORY] Failed to persist committee history:', histErr);
            }
          }
          return res.json({ success: true, result: parsed, fallback: false });
        }
      }

      const fallbackResults = ctx.runDeterministicQuantCommitteeFallback(data);
      res.json({ success: true, result: fallbackResults, fallback: true });
    } catch (err: any) {
      const fallbackResults = ctx.runDeterministicQuantCommitteeFallback(data);
      res.json({ success: true, result: fallbackResults, fallback: true });
    }
  });

  // POST /api/paper-trade/ai-analyze
  router.post('/paper-trade/ai-analyze', async (req: Request, res: Response) => {
    const { id, currentPrice, pnlPct, pnlUsd } = req.body;
    if (!id) {
      return res.status(400).json({ success: false, error: 'Missing trade id' });
    }

    const virtualTrades = ctx.getVirtualTrades();
    const trade = virtualTrades.find(t => t.id === id);
    if (!trade) {
      return res.status(404).json({ success: false, error: 'Paper trade not found' });
    }

    const safePrice = Number(currentPrice) || Number(trade.currentPrice) || Number(trade.entryPrice);
    const safePnlPct = pnlPct !== undefined ? Number(pnlPct) : 0;
    const safePnlUsd = pnlUsd !== undefined ? Number(pnlUsd) : 0;

    try {
      let decisionAction: 'HOLD' | 'CLOSE' | 'DCA' | 'UPDATE_SL' = 'HOLD';
      let decisionAdvice = 'Позиция удерживается в рамках расчетного диапазона волатильности.';
      let newSl: number | undefined;

      if (process.env.OFFLINE_MODE !== '1' && process.env.GEMINI_API_KEY) {
        try {
          const kb = ctx.getKnowledgeBase();
          const rules = kb.filter(isKnowledgeRuleActive).map(r => r.text).join('\n');
          const historyJson = JSON.stringify({
            highestPnlPct: (trade as any).highestPnlPct || 0,
            lowestPnlPct: (trade as any).lowestPnlPct || 0,
            dcaCount: (trade as any).dcaCount || 0,
            strategy: (trade as any).strategyId || 'QUANT_SCALP'
          });
          const prompt = ctx.getPositionManagerPrompt(
            trade.side,
            trade.symbol,
            rules,
            trade.entryPrice,
            safePrice,
            trade.leverage,
            trade.amount,
            safePnlUsd.toFixed(2),
            safePnlPct.toFixed(2),
            trade.mode || 'SEMI_AUTO',
            historyJson
          );

          const response = await ctx.runAiGeneration({
            priority: 1,
            model: DEFAULT_AI_MODEL,
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            config: {
              responseMimeType: 'application/json'
            }
          });

          if (!(response as any)?.isFallback) {
            const parsed = ctx.safeJsonParse(response.text, null);
            if (parsed && parsed.action) {
              decisionAction = parsed.action;
              decisionAdvice = parsed.advice || decisionAdvice;
              newSl = parsed.newSl;
            }
          }
        } catch {
          // Fallback to deterministic exit policy below
        }
      }

      const tradeSnapshot = {
        id: trade.id,
        symbol: trade.symbol,
        side: trade.side,
        entryPrice: trade.entryPrice,
        amount: trade.amount,
        leverage: trade.leverage || 10,
        createdAt: trade.openTime || Date.now(),
        highestPrice: (trade as any).highestPrice || trade.entryPrice,
        lowestPrice: (trade as any).lowestPrice || trade.entryPrice,
        stopLoss: trade.stopLoss,
        takeProfit: trade.takeProfit,
        pnl: safePnlUsd,
        pnlPercent: safePnlPct
      };
      const marketSnapshot = {
        currentPrice: safePrice,
        bid: safePrice,
        ask: safePrice
      };

      if (decisionAction === 'HOLD') {
        const exitEvaluation = ctx.evaluateExitPolicy(tradeSnapshot, marketSnapshot);
        if (exitEvaluation.kind === 'FULL_CLOSE' || exitEvaluation.kind === 'EMERGENCY_FULL_CLOSE') {
          decisionAction = 'CLOSE';
          decisionAdvice = `Срабатывание защитного протокола: ${exitEvaluation.reasonText || exitEvaluation.reasonCode}`;
        } else if (exitEvaluation.kind === 'MOVE_STOP') {
          decisionAction = 'UPDATE_SL';
          decisionAdvice = `Подтягивание стоп-лосса для защиты позиции (+${safePnlPct.toFixed(2)}%)`;
          newSl = exitEvaluation.newStopLoss;
        }
      }

      let isClosed = false;
      if (decisionAction === 'CLOSE') {
        const closeEventId = `close_ai_${Date.now()}_${trade.id}`;
        const closeResult = await ctx.executePaperTradeCloseTransaction(ctx.dbAtomicStore, {
          tradeId: trade.id,
          closeEventId,
          closeRatio: 1.0,
          pnl: safePnlUsd,
          isFullClose: true
        });
        if (closeResult && closeResult.success) {
          isClosed = true;
          trade.status = 'CLOSED';
          trade.closeTime = Date.now();
          trade.closePrice = safePrice;
          trade.pnl = safePnlUsd;
          trade.pnlPercent = safePnlPct;
          trade.aiAdvice = decisionAdvice;
          if (typeof closeResult.newBalance === 'number') {
            ctx.setVirtualBalance(closeResult.newBalance);
          }
        }
      }

      trade.lastAiCheck = Date.now();
      if (!isClosed) {
        ctx.saveTradeDB(trade, true);
      }

      res.json({
        success: true,
        tradeClosed: isClosed,
        result: {
          action: decisionAction,
          advice: decisionAdvice,
          newSl
        },
        trade
      });
    } catch (err: any) {
      res.json({
        success: true,
        tradeClosed: false,
        result: {
          action: 'HOLD',
          advice: 'Позиция в безопасной зоне (квант-контроль).'
        },
        trade
      });
    }
  });

  // POST /api/ai-analyze-signal
  router.post('/ai-analyze-signal', async (req: Request, res: Response) => {
    const { signal } = req.body;

    try {
      const kb = ctx.getKnowledgeBase();
      const rules = kb.filter(isKnowledgeRuleActive).map(r => r.text).join('\n');
      const signalJson = JSON.stringify(signal);
      const prompt = ctx.getSignalAnalysisPrompt(signalJson, rules);

      const response = await ctx.runAiGeneration({
        priority: 1,
        model: DEFAULT_AI_MODEL,
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        config: {
          responseMimeType: "application/json"
        }
      });

      const parsed = ctx.safeJsonParse(response.text, {
        techAnalyst: "Ошибка парсинга",
        riskManager: "Ошибка парсинга",
        consensus: "АВТО-HOLD",
        judgeDecision: "NEUTRAL",
        consensusReason: "Сбой ИИ анализа",
        aiScore: 0,
        approved: false
      });

      res.json({ success: true, result: parsed });
    } catch (e: any) {
      res.status(500).json({ success: false, error: e.message });
    }
  });

  // POST /api/ai-evaluate-closed-trade
  router.post('/ai-evaluate-closed-trade', async (req: Request, res: Response) => {
    const { trade, currentPrice, pnlPct, pnlUsd, reason } = req.body;
    try {
      const safePnlUsd = pnlUsd !== undefined && pnlUsd !== null ? pnlUsd : 0;
      const safePnlPct = pnlPct !== undefined && pnlPct !== null ? pnlPct : 0;

      const evalPrompt = ctx.getTradeEvaluationPrompt(
        trade.symbol,
        trade.side,
        trade.entryPrice,
        currentPrice,
        safePnlPct,
        safePnlUsd,
        reason
      );

      let responseText = "";
      try {
        const response = await ctx.runAiGeneration({
          priority: 1,
          model: DEFAULT_AI_MODEL,
          contents: [{ role: 'user', parts: [{ text: evalPrompt }] }],
          config: {
            responseMimeType: "application/json"
          }
        });
        if (response && !(response as any).isFallback && response.text) responseText = response.text;
      } catch (err: any) {
        console.warn("[/api/ai-evaluate-closed-trade] Gemini API quota limited. Generating Quantitative Trade Evaluation.");
      }

      const result = ctx.safeJsonParse(responseText, {});

      if (!result.evaluation || result.evaluation.includes("AI недоступен") || result.evaluation.includes("кулдаун")) {
        const isWin = safePnlPct > 0;
        const isBreakeven = Math.abs(safePnlPct) < 0.2;
        const sideStr = trade.side === 'SHORT' ? 'ШОРТ' : 'ЛОНГ';

        if (isBreakeven) {
          result.evaluation = `Позиция ${sideStr} по ${trade.symbol} закрыта в безубыток. Активирована динамическая защита капитала при откатном движении.`;
          result.learnedRule = `При затухании импульса переводить стоп-лосс в безубыток без риска для баланса.`;
        } else if (isWin) {
          result.evaluation = `Сделка ${sideStr} по ${trade.symbol} закрыта с прибылью (+${safePnlPct.toFixed(2)}%). Использована фиксация профита на импульсе по сигналу ${reason || 'квант-алгоритма'}.`;
          result.learnedRule = `Фиксировать прибыль на локальных экстремумах при ослаблении объемов торгов.`;
        } else {
          result.evaluation = `Сделка ${sideStr} по ${trade.symbol} закрыта с ограничением убытка (${safePnlPct.toFixed(2)}%). Риск-менеджер купировал просадку согласно лимиту защиты депозита.`;
          result.learnedRule = `При выходе цены за локальный уровень поддержки закрывать позицию для сохранения маржи.`;
        }
      }

      res.json({ success: true, result });
    } catch (e: any) {
      res.status(500).json({ success: false, error: e.message });
    }
  });

  // POST /api/paper-trade/ai-update
  router.post('/paper-trade/ai-update', async (req: Request, res: Response) => {
    const { id, advice, action, currentPrice, pnlPct, pnlUsd, newSl } = req.body;
    const virtualTrades = ctx.getVirtualTrades();
    const trade = virtualTrades.find(t => t.id === id);
    if (!trade) return res.status(404).json({ success: false, error: 'Trade not found' });
    trade.aiAdvice = advice;
    trade.lastAiCheck = Date.now();
    const globalSettings = ctx.getGlobalSettings ? ctx.getGlobalSettings() : {};
    const minAutoClosePct = Number(globalSettings?.minNormalAutoCloseNetPnlPct ?? globalSettings?.exitMinNormalAutoCloseNetPnlPct ?? 6.0);

    if (trade.mode === 'AUTO' && action === 'CLOSE') {
      if (pnlPct > 0 && pnlPct < minAutoClosePct) {
        console.log(`[AI GUARD] AI requested CLOSE on profit of only ${pnlPct.toFixed(2)}% (< ${minAutoClosePct}%) for ${trade.symbol}. Overridden to HOLD.`);
        trade.aiAdvice = `Запрет на микро-закрытия (${pnlPct.toFixed(2)}%): ИИ рекомендовал закрыть сделку, но система удержала ее, ожидая более сильный профит.`;
      } else {
        let txResult: any = null;
        if (!(trade as any).isAutoLearning && !trade.isReal && typeof ctx.executePaperTradeCloseTransaction === 'function') {
          try {
            txResult = await ctx.executePaperTradeCloseTransaction(ctx.dbAtomicStore, {
              tradeId: trade.id,
              closeEventId: `close_aiupd_${Date.now()}_${trade.id}`,
              closeRatio: 1.0,
              pnl: Number(pnlUsd || 0),
              isFullClose: true
            });
          } catch {}
        }
        trade.status = 'CLOSED';
        trade.closeTime = Date.now();
        trade.closePrice = currentPrice;
        trade.feedback = pnlPct > 0 ? 'SUCCESS' : (pnlPct < 0 ? 'FAILED' : 'BREAKEVEN');
        trade.notes = `Auto-closed by AI (${trade.mode}). Reason: ${advice}`;
        if (!trade.history) trade.history = [];
        trade.history.push({ time: Date.now(), type: 'CLOSE', price: currentPrice, amount: trade.amount });
        trade.pnlPercent = pnlPct;
        trade.pnl = pnlUsd;
        if (!(trade as any).isAutoLearning && !trade.isReal) {
          if (txResult && typeof txResult.newBalance === 'number') {
            ctx.setVirtualBalance(Number(txResult.newBalance.toFixed(2)));
          } else {
            const tradeMargin = (trade as any).margin || (trade as any).initialMargin || (trade.amount ? trade.amount / (trade.leverage || 1) : 0);
            ctx.setVirtualBalance(Number((ctx.getVirtualBalance() + tradeMargin + (trade.pnl || 0)).toFixed(2)));
          }
          ctx.saveBalanceDB();
        }
        if (trade.isReal) {
          ctx.sendTelegramMessage(`🤖 <b>AI Manager: Closed Trade (${trade.mode})</b>\n\nSymbol: ${trade.symbol}\nSide: ${trade.side}\nExit: $${currentPrice}\nPnL: ${trade.pnl > 0 ? '+' : ''}${trade.pnl?.toFixed(2)} USDT\nReason: ${advice}`);
        }
      }
    } else if (trade.mode === 'AUTO' && action === 'DCA') {
      const globalSettings = ctx.getGlobalSettings ? ctx.getGlobalSettings() : {};
      if (globalSettings?.isDcaEnabled === false) {
        trade.aiAdvice = `Усреднение (DCA) отключено в настройках (isDcaEnabled=false). Позиция удержана.`;
      } else {
        const dcaAmount = trade.amount * 0.5;
        const tradeLeverage = Math.max(1, Number(trade.leverage || 1));
        const dcaMargin = Number((dcaAmount / tradeLeverage).toFixed(2));
        const oldEntry = trade.entryPrice;
        const currentCoins = trade.amount / oldEntry;
        const newCoins = dcaAmount / currentPrice;
        const totalNotional = trade.amount + dcaAmount;
        const totalCoins = currentCoins + newCoins;
        const newEntryPrice = totalNotional / totalCoins;

        // Read previous margin BEFORE mutating trade.amount so initial margin is never double-counted
        const prevMargin = Number((trade as any).margin || (trade.amount / tradeLeverage));

        if (trade.takeProfit) {
          trade.takeProfit = formatPricePrecision(newEntryPrice * (trade.takeProfit / oldEntry));
        }
        if (trade.stopLoss) {
          trade.stopLoss = formatPricePrecision(newEntryPrice * (trade.stopLoss / oldEntry));
        }
        if (trade.tpStages) {
          trade.tpStages.forEach((stage: any) => {
            stage.targetPrice = formatPricePrecision(newEntryPrice * (stage.targetPrice / oldEntry));
          });
        }

        trade.entryPrice = formatPricePrecision(newEntryPrice);
        trade.amount = totalNotional;
        trade.margin = Number((prevMargin + dcaMargin).toFixed(2));
        trade.initialMargin = trade.margin;
        if (!trade.history) trade.history = [];
        trade.history.push({ time: Date.now(), type: 'AVERAGE', price: currentPrice, amount: dcaAmount, margin: dcaMargin });
        if (!trade.isReal && !(trade as any).isAutoLearning) {
          ctx.setVirtualBalance(Number((ctx.getVirtualBalance() - dcaMargin).toFixed(2)));
          ctx.saveBalanceDB();
        }

        const isRealLabel = trade.isReal ? "REAL" : "VIRTUAL";
        ctx.logStructured(
          'info',
          'AUTOPILOT',
          `AI Manager executed DCA (${isRealLabel}) for ${trade.symbol}. Added Notional: $${dcaAmount.toFixed(2)} USDT at price $${formatPriceStr(currentPrice)}. New average entry: $${formatPriceStr(trade.entryPrice)}.`,
          trade.symbol,
          { tradeId: trade.id, amount: dcaAmount, price: currentPrice, newEntry: trade.entryPrice, isReal: trade.isReal }
        );
        if (trade.isReal) {
          ctx.sendTelegramMessage(`🤖 <b>AI Manager: Executed DCA (${trade.mode})</b>\n\nSymbol: ${trade.symbol}\nPrice: $${formatPriceStr(currentPrice)}\nNew Entry: $${formatPriceStr(trade.entryPrice)}\nNew TP: $${trade.takeProfit ? formatPriceStr(trade.takeProfit) : 'N/A'}`);
          trade.isExchangeSlTpSynced = false;
          trade.needsSlTpSync = true;
          ctx.saveTradeDB(trade);
          ctx.setRealTradeSlTpOnExchange(trade.symbol, trade.side, trade.stopLoss, trade.takeProfit)
            .then(success => {
              if (success) {
                trade.isExchangeSlTpSynced = true;
                trade.needsSlTpSync = false;
                ctx.saveTradeDB(trade);
                console.log(`[AI UPDATE DCA REAL SL/TP SYNC] Inline sync succeeded for ${trade.symbol}`);
              }
            })
            .catch(err => {
              console.log(`[AI UPDATE DCA REAL SL/TP SYNC ERR]:`, err.message);
            });
        }
      }
    } else if (trade.mode === 'AUTO' && action === 'UPDATE_SL' && newSl) {
      const oldSl = trade.stopLoss;
      trade.stopLoss = newSl;

      if (!trade.history) trade.history = [];
      trade.history.push({
        time: Date.now(),
        type: 'ADJUST_SL_TP',
        price: newSl,
        amount: trade.takeProfit || 0,
        notes: advice || `ИИ-Менеджер скорректировал Stop Loss`
      });

      const isRealLabel = trade.isReal ? "REAL" : "VIRTUAL";
      ctx.logStructured(
        'info',
        'AUTOPILOT',
        `AI Manager adjusted SL (${isRealLabel}) for ${trade.symbol}: SL $${oldSl || 'N/A'} ➡️ $${newSl}. Reason: ${advice}`,
        trade.symbol,
        { tradeId: trade.id, stopLoss: newSl, oldSl, isReal: trade.isReal }
      );

      if (trade.isReal) {
        ctx.sendTelegramMessage(`🤖 <b>AI Manager: Adjusted Stop Loss</b>\n\nSymbol: ${trade.symbol}\nStop Loss: $${oldSl || 'N/A'} ➡️ <b>$${newSl}</b>\nTake Profit: <b>$${trade.takeProfit}</b>\n\n💬 ${advice}`);
      }
    } else if (trade.mode === 'SEMI_AUTO' && trade.lastAiAction !== action && (action === 'CLOSE' || action === 'DCA' || action === 'UPDATE_SL')) {
      trade.lastAiAction = action;
      const typeStr = action === 'CLOSE' ? 'ЗАКРЫТЬ' : action === 'DCA' ? 'УСРЕДНИТЬ' : 'СТОП ЛОСС';
      if (trade.isReal) {
        ctx.sendTelegramMessage(`🤖 <b>AI Manager: РЕКОМЕНДАЦИЯ (ПОЛУАВТО)</b>\n\nМонета: ${trade.symbol}\nДействие: <b>${typeStr}</b>\nЦена: $${currentPrice}\n\n📝 ${advice}`);
      }
    }
    ctx.saveTradeDB(trade);
    ctx.streamEmitter.emit('signals_updated');
    res.json({ success: true, data: trade, balance: ctx.getVirtualBalance() });
  });

  // POST /api/paper-trade/update-state
  router.post('/paper-trade/update-state', (req: Request, res: Response) => {
    const { id, highestPrice, lowestPrice, trailingStopActive, stopLoss, takeProfit, tpStages, aiEvaluation, feedback, notes, closePrice, pnl, pnlPercent, outcome } = req.body;
    const virtualTrades = ctx.getVirtualTrades();
    const trade = virtualTrades.find(t => t.id === id);
    if (!trade) return res.status(404).json({ success: false, error: 'Trade not found' });

    if (highestPrice !== undefined) trade.highestPrice = highestPrice;
    if (lowestPrice !== undefined) trade.lowestPrice = lowestPrice;
    if (trailingStopActive !== undefined) trade.trailingStopActive = trailingStopActive;
    if (stopLoss !== undefined) trade.stopLoss = stopLoss;
    if (takeProfit !== undefined) trade.takeProfit = takeProfit;
    if (tpStages !== undefined) trade.tpStages = tpStages;
    if (aiEvaluation !== undefined) trade.aiEvaluation = aiEvaluation;
    if (feedback !== undefined) trade.feedback = feedback;
    if (notes !== undefined) trade.notes = notes;
    if (closePrice !== undefined) trade.closePrice = closePrice;
    if (pnl !== undefined) trade.pnl = pnl;
    if (pnlPercent !== undefined) trade.pnlPercent = pnlPercent;
    if (outcome !== undefined) trade.outcome = outcome;

    ctx.saveTradeDB(trade);
    if (trade.isReal && (stopLoss !== undefined || takeProfit !== undefined)) {
      trade.isExchangeSlTpSynced = false;
      trade.needsSlTpSync = true;
      ctx.saveTradeDB(trade);
      ctx.setRealTradeSlTpOnExchange(trade.symbol, trade.side, trade.stopLoss, trade.takeProfit)
        .then(success => {
          if (success) {
            trade.isExchangeSlTpSynced = true;
            trade.needsSlTpSync = false;
            ctx.saveTradeDB(trade);
          }
        })
        .catch(err => {
          console.log('[REAL SL/TP SYS SYNC ERR]:', err.message);
        });
    }
    ctx.streamEmitter.emit('signals_updated');
    res.json({ success: true, data: trade });
  });

  // POST /api/backtest/production-path
  // Immutable historical input, isolated temporary PAPER store, no exchange calls.
  router.post('/backtest/production-path', async (req: Request, res: Response) => {
    try {
      const body = req.body || {};
      const payloadBytes = Buffer.byteLength(JSON.stringify(body), 'utf8');
      if (payloadBytes > 2_000_000) {
        return res.status(413).json({ success: false, error: 'Production-path backtest payload exceeds 2 MB' });
      }
      if (!Array.isArray(body.decisions) || body.decisions.length === 0) {
        return res.status(400).json({ success: false, error: 'A non-empty decisions array is required' });
      }
      if (body.decisions.length > 100) {
        return res.status(413).json({ success: false, error: 'At most 100 decisions are allowed per request' });
      }
      const candleCount = body.decisions.reduce((sum: number, decision: any) =>
        sum + (Array.isArray(decision?.candles) ? decision.candles.length : 0), 0);
      if (candleCount > 10_000) {
        return res.status(413).json({ success: false, error: 'At most 10000 candles are allowed per request' });
      }
      const requestedOptions = body.options && typeof body.options === 'object' ? body.options : {};
      const report = await runProductionPathBacktest({
        settings: body.settings ?? ctx.getGlobalSettings(),
        decisions: body.decisions,
        knowledgeBase: Array.isArray(body.knowledgeBase)
          ? body.knowledgeBase.slice(0, 200)
          : ctx.getKnowledgeBase().slice(0, 200),
        options: {
          ...requestedOptions,
          maxDecisions: Math.min(100, Number(requestedOptions.maxDecisions) || 100),
          bootstrapIterations: Math.min(2000, Number(requestedOptions.bootstrapIterations) || 1000),
          randomBaselineIterations: Math.min(2000, Number(requestedOptions.randomBaselineIterations) || 500)
        }
      });
      return res.json({ success: true, data: report });
    } catch (error: any) {
      const code = String(error?.message || 'PRODUCTION_PATH_BACKTEST_FAILED');
      const isValidation = ['DECISIONS_ARRAY_REQUIRED', 'POSITIVE_DECISION_TIME_REQUIRED'].includes(code);
      return res.status(isValidation ? 400 : 500).json({ success: false, error: code });
    }
  });

  // POST /api/backtest
  // Legacy simplified seven-day estimator; not a production-path or forward-OOS report.
  router.post('/backtest', async (req: Request, res: Response) => {
    const { targets } = req.body;

    if (!targets || !Array.isArray(targets) || targets.length === 0) {
      return res.status(400).json({ success: false, error: 'Нет монет для бэктеста' });
    }

    try {
      const globalSettings = ctx.getGlobalSettings ? ctx.getGlobalSettings() : {};
      const costModel = getCostModel(globalSettings);
      const roundTripCostRatio = roundTripCostPct(costModel); // e.g. 0.0016 (0.16% of notional)
      const leverage = Math.max(1, Number(globalSettings?.defaultLeverage || 5));

      let totalTrades = 0;
      let totalWins = 0;
      let totalPnLPercent = 0;
      let peakPnLPercent = 0;
      let maxDrawdown = 0;
      let currentPnLPercent = 0;

      const since = Date.now() - 7 * 24 * 60 * 60 * 1000;
      const activeExchanges: Record<string, Exchange> = {};
      const globalRaw = ctx.getGlobalRawOHLCV?.() || {};

      for (const target of targets) {
        let symbol = String(target.symbol || '');
        if (!symbol) continue;
        const exchangeName = normalizeExchangeId(target.exchange || DEFAULT_EXCHANGE);
        if (!symbol.includes('/')) symbol = symbol.replace(/USDT$/i, '/USDT');
        const cleanSym = symbol.replace(/[\/:]/g, '').toUpperCase();
        const baseSym = cleanSym.replace(/USDT$/, '');

        try {
          let ohlcv: any[][] | null = null;

          // 1. Prefer cached candles in offline/test mode or if exchange is blocked
          const cachedCandles = globalRaw[cleanSym]?.['1h'] || globalRaw[cleanSym]?.['15m'] || globalRaw[baseSym]?.['1h'] || globalRaw[baseSym]?.['15m'];
          const offlineOnly = process.env.OFFLINE_MODE === '1' || process.env.TEST_MODE === '1';

          if (offlineOnly && Array.isArray(cachedCandles) && cachedCandles.length >= 20) {
            ohlcv = cachedCandles;
          } else if (!offlineOnly) {
            if (!activeExchanges[exchangeName]) {
              activeExchanges[exchangeName] = new ccxt.weex({
                enableRateLimit: true,
                timeout: 8000,
                headers: MarketDataHubService.WEEX_HEADERS
              });
            }
            const currentExchange = activeExchanges[exchangeName];
            if (currentExchange) {
              try {
                const curSymbol = ctx.formatFuturesSymbol ? ctx.formatFuturesSymbol(symbol, exchangeName) : symbol;
                ensureExchangeMarket(currentExchange, curSymbol);
                ohlcv = await currentExchange.fetchOHLCV(curSymbol, '1h', since, 200);
              } catch {
                // Fallback to cached candles below if network fails
              }
            }
          }

          if ((!ohlcv || ohlcv.length < 20) && Array.isArray(cachedCandles) && cachedCandles.length >= 20) {
            ohlcv = cachedCandles;
          }
          if (!ohlcv || ohlcv.length < 20) continue;

          const closes = ohlcv.map(c => Number(c[4]));
          const highs = ohlcv.map(c => Number(c[2]));
          const lows = ohlcv.map(c => Number(c[3]));
          const opens = ohlcv.map(c => Number(c[1]));
          const volumes = ohlcv.map(c => Number(c[5] || 0));
          const rsiValues = RSI.calculate({ values: closes, period: 14 });

          let activeTrade: {
            id: string;
            side: 'LONG' | 'SHORT';
            entryPrice: number;
            stopLoss: number;
            takeProfit: number;
            highestPrice: number;
            lowestPrice: number;
            createdAt: number;
          } | null = null;

          for (let i = 15; i < ohlcv.length; i++) {
            const price = closes[i];
            const high = highs[i];
            const low = lows[i];
            const open = opens[i];
            const barTime = Number(ohlcv[i][0] || Date.now());
            const currentRSI = rsiValues[i - 14] ?? 50;
            if (!isFinite(price) || price <= 0) continue;

            // Compute rolling VWAP & simple SAR proxy from recent 14 bars
            let pvSum = 0;
            let vSum = 0;
            let rollHigh = high;
            let rollLow = low;
            for (let k = Math.max(0, i - 14); k <= i; k++) {
              const tp = (highs[k] + lows[k] + closes[k]) / 3;
              const vol = Math.max(1, volumes[k]);
              pvSum += tp * vol;
              vSum += vol;
              if (highs[k] > rollHigh) rollHigh = highs[k];
              if (lows[k] < rollLow) rollLow = lows[k];
            }
            const vwap = vSum > 0 ? pvSum / vSum : price;
            const prevClose = closes[i - 1];
            const sar = price < prevClose ? rollHigh : rollLow;
            const lookbackIdx = Math.max(0, i - 10);
            const change24h = closes[lookbackIdx] > 0 ? ((price - closes[lookbackIdx]) / closes[lookbackIdx]) * 100 : 0;
            const avgVol = vSum / 15;
            const barQuoteVol = Math.max(100000, volumes[i] * price * 24);

            if (!activeTrade) {
              const decision = evaluateStrategySignal({
                symbol: cleanSym,
                marketType: 'FUTURES',
                tradingMode: 'FUTURES',
                price,
                high,
                low,
                open,
                vwap,
                sar,
                rsi: currentRSI,
                change24h,
                volume24h: barQuoteVol,
                avgVolume: Math.max(50000, avgVol * price * 24),
                bidSpreadPct: 0.0005,
                fundingRate: 0.0001,
                activeStrategy: globalSettings?.activeStrategy,
                allowedDirections: globalSettings?.allowedTradingDirections || 'BOTH',
                isAggressiveMode: globalSettings?.autopilotAggressiveness === 'aggressive'
              });

              if (decision.action !== 'NO_TRADE' && (decision.side === 'LONG' || decision.side === 'SHORT')) {
                const slDist = 0.025;
                const tpDist = 0.05;
                activeTrade = {
                  id: `bt_${cleanSym}_${i}`,
                  side: decision.side,
                  entryPrice: price,
                  stopLoss: decision.side === 'LONG' ? price * (1 - slDist) : price * (1 + slDist),
                  takeProfit: decision.side === 'LONG' ? price * (1 + tpDist) : price * (1 - tpDist),
                  highestPrice: price,
                  lowestPrice: price,
                  createdAt: barTime
                };
              }
            } else {
              if (high > activeTrade.highestPrice) activeTrade.highestPrice = high;
              if (low < activeTrade.lowestPrice) activeTrade.lowestPrice = low;

              const exitDecision = ctx.evaluateExitPolicy(
                {
                  id: activeTrade.id,
                  symbol: cleanSym,
                  side: activeTrade.side,
                  entryPrice: activeTrade.entryPrice,
                  currentPrice: price,
                  amount: 100,
                  leverage,
                  stopLoss: activeTrade.stopLoss,
                  takeProfit: activeTrade.takeProfit,
                  highestPrice: activeTrade.highestPrice,
                  lowestPrice: activeTrade.lowestPrice,
                  createdAt: activeTrade.createdAt
                },
                {
                  currentPrice: price,
                  bid: price * (1 - 0.0002),
                  ask: price * (1 + 0.0002),
                  estimatedFeePct: costModel.feeRatePerSide,
                  estimatedSlippagePct: costModel.slippageRoundTrip,
                  currentTime: barTime
                }
              );

              if (exitDecision.kind === 'FULL_CLOSE' || exitDecision.kind === 'EMERGENCY_FULL_CLOSE') {
                const rawMovePct = activeTrade.side === 'LONG'
                  ? ((price - activeTrade.entryPrice) / activeTrade.entryPrice) * 100
                  : ((activeTrade.entryPrice - price) / activeTrade.entryPrice) * 100;
                const netLeveragedPnlPct = (rawMovePct - roundTripCostRatio * 100) * leverage;

                totalTrades++;
                if (netLeveragedPnlPct > 0) totalWins++;
                totalPnLPercent += netLeveragedPnlPct;
                currentPnLPercent += netLeveragedPnlPct;
                if (currentPnLPercent > peakPnLPercent) peakPnLPercent = currentPnLPercent;
                const dd = peakPnLPercent - currentPnLPercent;
                if (dd > maxDrawdown) maxDrawdown = dd;
                activeTrade = null;
              } else if (exitDecision.kind === 'MOVE_STOP' && typeof exitDecision.newStopLoss === 'number') {
                activeTrade.stopLoss = exitDecision.newStopLoss;
              }
            }
          }
        } catch (e) {
          console.error('Backtest fetch error for symbol:', symbol, e);
        }
      }

      res.json({
        success: true,
        results: {
          pnl: parseFloat(totalPnLPercent.toFixed(2)),
          winRate: totalTrades > 0 ? parseFloat(((totalWins / totalTrades) * 100).toFixed(2)) : 0,
          totalTrades,
          maxDrawdown: parseFloat(Math.abs(maxDrawdown).toFixed(2))
        }
      });
    } catch (error: any) {
      res.status(500).json({ success: false, error: 'Ошибка расчетов: ' + error.message });
    }
  });

  // GET /api/chart/:exchange/:symbol*
  router.get('/chart/:exchange/:symbol*', async (req: Request, res: Response) => {
    let { exchange } = req.params;
    const globalSettings = ctx.getGlobalSettings();
    if (exchange && exchange.toLowerCase() === 'real') {
      const config = globalSettings.exchangeApiConfig;
      exchange = (config && config.isEnabled && config.exchange) ? config.exchange : 'weex';
    }

    const p = req.params as any;
    const rawSymbol = (p.symbol || '') + (p[0] || '');
    const timeframes = ['1m', '5m', '15m', '1h', '4h', '1d'];
    const tf = timeframes.includes(req.query.tf as string) ? (req.query.tf as string) : '15m';

    let realSymbol = decodeURIComponent(rawSymbol).trim();
    if (!realSymbol.includes('/')) {
      const matches = realSymbol.match(/^([A-Z0-9]+)(USDT)$/i);
      if (matches) realSymbol = `${matches[1].toUpperCase()}/${matches[2].toUpperCase()}`;
      else if (!realSymbol.includes(':')) realSymbol = realSymbol + '/USDT';
    }

    const baseToken = realSymbol.split(/[\/:-]/)[0].toUpperCase();
    const cleanSym = `${baseToken}USDT`;
    const reqEx = (exchange || 'weex').toLowerCase();

    const cacheKey = `${reqEx}_${realSymbol}_${tf}`;
    const now = Date.now();
    const ohlcvCache = ctx.getOhlcvCache();
    const pendingChartRequests = ctx.getPendingChartRequests();

    // 1. Direct memory cache hit (TTL 60s for live chart freshness)
    if (ohlcvCache[cacheKey] && (now - ohlcvCache[cacheKey].timestamp < 60000)) {
      return res.json({ success: true, data: ohlcvCache[cacheKey].data });
    }

    // 2. Instant memory hit from background scanner (0ms latency!)
    const globalRaw = ctx.getGlobalRawOHLCV?.();
    if (globalRaw) {
      const candArray = globalRaw[cleanSym]?.[tf] || globalRaw[baseToken]?.[tf];
      if (Array.isArray(candArray) && candArray.length >= 10) {
        const formatted = candArray.map((c: any) => ({
          time: Math.floor(c[0] / 1000),
          open: c[1],
          high: c[2],
          low: c[3],
          close: c[4],
          volume: c[5]
        }));
        ohlcvCache[cacheKey] = { data: formatted, timestamp: now };
        return res.json({ success: true, data: formatted });
      }
    }

    const isInvalidSymbolErr = (err: any): boolean => {
      const msg = String(err?.message || err || '');
      return (
        msg.includes('-1142') ||
        msg.includes("Parameter 'symbol' is invalid") ||
        msg.includes('does not have market symbol') ||
        msg.includes('symbol not found') ||
        msg.includes('not available on')
      );
    };

    // Guard synthetic test/placeholder symbols (e.g. TESTUSDT) before touching live WEEX API
    if (/^TEST\d*$/i.test(baseToken)) {
      return res.json({
        success: true,
        data: [],
        unsupportedSymbol: true,
        message: `Chart symbol ${realSymbol} is a synthetic/test symbol and is not queried on ${reqEx}`
      });
    }

    // 3. In-flight request deduplication
    if (pendingChartRequests[cacheKey]) {
      try {
        const data = await pendingChartRequests[cacheKey];
        if (data && typeof data === 'object' && !Array.isArray(data) && (data as any).unsupportedSymbol) {
          return res.json({ success: true, data: [], unsupportedSymbol: true, message: (data as any).message });
        }
        return res.json({ success: true, data });
      } catch (e) {
        // Fallback to fetchTask
      }
    }

    const fetchTask = async () => {
      const restBlockedExchanges = ctx.getRestBlockedExchanges();

      const candidateExchanges = ['weex']
        .filter((val) => !restBlockedExchanges.has(val));

      let lastError: any = null;
      let sawOnlyInvalidSymbolError = false;
      for (const exName of candidateExchanges) {
        const ctxExchanges = ctx.getCcxtExchanges ? ctx.getCcxtExchanges() : undefined;
        const curEx = isTestOrOffline
          ? (ctxExchanges && ctxExchanges[exName])
          : (chartCcxtClients[exName] || (ctxExchanges && ctxExchanges[exName]));
        if (!curEx) continue;

        // Resolve symbol specifically for this exchange
        const curSymbol = ctx.formatFuturesSymbol(realSymbol, 'weex');

        // CRITICAL: Pre-seed market on CCXT instance to prevent slow loadMarkets() network downloads
        ensureExchangeMarket(curEx, curSymbol);

        try {
          // Strict 3800ms timeout per exchange so chart never hangs
          const fetchPromise = curEx.fetchOHLCV(curSymbol, tf, undefined, 100);
          const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error(`Fetch timed out after 3800ms on ${exName}`)), 3800));
          const ohlcv: any = await Promise.race([fetchPromise, timeoutPromise]);

          if (Array.isArray(ohlcv) && ohlcv.length > 0) {
            const formatted = ohlcv.map((c: any) => ({
              time: Math.floor(c[0] / 1000),
              open: c[1],
              high: c[2],
              low: c[3],
              close: c[4],
              volume: c[5]
            }));

            // Multi-key caching for instant subsequent hits
            ohlcvCache[cacheKey] = { data: formatted, timestamp: Date.now() };
            ohlcvCache[`${exName}_${curSymbol}_${tf}`] = { data: formatted, timestamp: Date.now() };
            ohlcvCache[`${reqEx}_${baseToken}USDT_${tf}`] = { data: formatted, timestamp: Date.now() };
            ohlcvCache[`${reqEx}_${baseToken}/USDT_${tf}`] = { data: formatted, timestamp: Date.now() };

            // Persist into memory store
            if (globalRaw) {
              if (!globalRaw[cleanSym]) (globalRaw as any)[cleanSym] = {};
              (globalRaw as any)[cleanSym][tf] = ohlcv;
            }

            console.log(`[CHART] Successfully fetched ${ohlcv.length} candles for ${curSymbol} (${tf}) via ${exName}`);
            return formatted;
          }
        } catch (err: any) {
          lastError = err;
          const msg = err.message || '';
          if (isInvalidSymbolErr(err)) {
            sawOnlyInvalidSymbolError = true;
            console.debug(`[CHART] Symbol ${curSymbol} not available on ${exName} (${msg.slice(0, 80)})`);
          } else {
            sawOnlyInvalidSymbolError = false;
            console.warn(`[CHART] Attempt on ${exName} for ${curSymbol} failed: ${msg.slice(0, 100)}`);
          }
          if (msg.includes('451') || msg.includes('Unavailable For Legal Reasons') || msg.includes('restricted') || msg.includes('Cloudflare') || msg.includes('403')) {
            restBlockedExchanges.add(exName);
          }
        }
      }

      if (lastError && sawOnlyInvalidSymbolError) {
        return {
          unsupportedSymbol: true,
          message: `Symbol ${realSymbol} is not supported on ${candidateExchanges.join(',') || reqEx}`
        };
      }

      throw lastError || new Error(`Could not fetch candles for ${realSymbol} (${tf}) from any available exchange.`);
    };

    try {
      pendingChartRequests[cacheKey] = fetchTask();
      const result: any = await pendingChartRequests[cacheKey];
      delete pendingChartRequests[cacheKey];
      if (result && typeof result === 'object' && !Array.isArray(result) && result.unsupportedSymbol) {
        return res.json({ success: true, data: [], unsupportedSymbol: true, message: result.message });
      }
      res.json({ success: true, data: result });
    } catch (e: any) {
      delete pendingChartRequests[cacheKey];
      console.error(`[CHART ERROR] Failed to fetch chart data for ${rawSymbol} (${tf}):`, e.message);
      res.status(500).json({ success: false, error: e.message });
    }
  });

  return router;
}
