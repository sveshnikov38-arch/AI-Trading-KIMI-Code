import { clipModelWeight } from './quantModelTrainer.ts';
import { DEFAULT_AI_MODEL } from '../config/aiModels.ts';

export interface RetrospectiveEngineContext {
  getCachedDB: () => any;
  flushDB: () => Promise<void>;
  syncToFirebase: (db: any) => Promise<void>;
  isFirebaseFirestoreDisabled: boolean;
  getDb: () => any;
  getModelWeights: () => Record<string, number>;
  setModelWeights: (weights: Record<string, number>) => void;
  getModelStatus: () => { totalLearnedTrades: number; lastRetrained: number; isTrainingActive: boolean };
  saveSettings: () => void;
  getVirtualTrades: () => any[];
  getKnowledgeBase: () => any[];
  saveKnowledgeDB: (rule: any) => Promise<void>;
  runAiGeneration: (params: any) => Promise<any>;
  safeJsonParse: (json: string, fallback: any) => any;
  cleanSymbol: (sym: string) => string;
  runNewAIPerformanceOptimizationCircuit: (manual?: boolean) => Promise<any>;
  streamEmitter: { emit: (event: string, ...args: any[]) => boolean };
  isMainThread: boolean;
  onRetrainModel?: () => Promise<void>;
}

export function createRetrospectiveEngine(ctx: RetrospectiveEngineContext) {
  const DEAD_ZONE_PCT = 0.5;

  async function onTradeClosedIncremental(trade: any) {
    try {
      if (!trade || !trade.features || trade.outcome === undefined || trade.incrementalLearned) return;
      if (Math.abs(trade.pnlPercent || 0) < DEAD_ZONE_PCT) {
        trade.incrementalLearned = true; // помечаем как обработанную, чтобы не пытаться снова
        return;
      }

      // T3.2: В обучение берем только side-aware сделки или старые SHORT
      const isLegacyLong = trade.side === 'LONG' && trade.featuresVersion !== 2;
      if (isLegacyLong) {
        trade.incrementalLearned = true;
        return;
      }
      trade.incrementalLearned = true;

      // Incremental reinforcement step
      const learningRate = 0.02;
      const l2Lambda = 0.01;
      const paddedFeatures = [...trade.features];
      while (paddedFeatures.length < 11) {
        paddedFeatures.push(0);
      }
      const x = [1, ...paddedFeatures];
      const y = trade.outcome; // 1 (win) or 0 (loss)

      const modelWeights = ctx.getModelWeights();
      let weights = [
        modelWeights.beta0, modelWeights.beta1, modelWeights.beta2, modelWeights.beta3,
        modelWeights.beta4, modelWeights.beta5, modelWeights.beta6, modelWeights.beta7,
        modelWeights.beta8, modelWeights.beta9, modelWeights.beta10, modelWeights.beta11
      ];

      let z = 0;
      for (let j = 0; j < 12; j++) z += weights[j] * x[j];
      const p = 1 / (1 + Math.exp(-z));
      const error = p - y;

      const pnlWeight = Math.max(Math.abs(trade.pnlPercent || 1.0), 1.0);

      for (let j = 0; j < 12; j++) {
        const gradient = error * x[j] * pnlWeight;
        const regularization = l2Lambda * weights[j];
        weights[j] -= learningRate * (gradient + regularization);
      }

      // T3.3: Ограничение весов MODEL_WEIGHT_ABS_MAX
      ctx.setModelWeights({
        beta0: clipModelWeight(weights[0], 'beta0'),
        beta1: clipModelWeight(weights[1], 'beta1'),
        beta2: clipModelWeight(weights[2], 'beta2'),
        beta3: clipModelWeight(weights[3], 'beta3'),
        beta4: clipModelWeight(weights[4], 'beta4'),
        beta5: clipModelWeight(weights[5], 'beta5'),
        beta6: clipModelWeight(weights[6], 'beta6'),
        beta7: clipModelWeight(weights[7], 'beta7'),
        beta8: clipModelWeight(weights[8], 'beta8'),
        beta9: clipModelWeight(weights[9], 'beta9'),
        beta10: clipModelWeight(weights[10], 'beta10'),
        beta11: clipModelWeight(weights[11], 'beta11')
      });

      console.log(`[INCREMENTAL LEARNING] Applied instant self-correction for ${trade.symbol}. Win/Loss Weight: ${pnlWeight.toFixed(2)}. Outcome: ${y === 1 ? 'WIN' : 'LOSS'}.`);
      ctx.saveSettings();
    } catch (e) {
      console.error('[INCREMENTAL LEARNING] Error:', e);
    }
  }

  async function runRetrospectiveAnalysisBackground(trade: any) {
    try {
      const currentPrice = trade.closePrice || trade.entryPrice;
      const pnlPct = trade.pnlPercent !== undefined ? trade.pnlPercent : 0;
      
      let historyStr = "Нет истории";
      if (trade.history && Array.isArray(trade.history)) {
        historyStr = trade.history.map((h: any) => `[${new Date(h.time).toISOString().slice(11, 19)}] ${h.type} на цене ${h.price} ($${h.amount || h.qty || ''})`).join(', ');
      }

      const retrospectivePrompt = `
        Ты — элитный аналитик криптовалютных систем и ретроспективный аудитор сделок. Твоя единственная цель — провести детальный честный разбор закрытой сделки и извлечь микро-уроки для торгового ИИ-агента.

        ИНФОРМАЦИЯ О ЗАКРЫТОЙ СДЕЛКЕ:
        - Символ: ${trade.symbol}
        - Направление: ${trade.side}
        - Итоговый PnL: ${pnlPct.toFixed(2)}% ($${(trade.pnl || 0).toFixed(2)})
        - Цена входа (средняя): ${trade.entryPrice}
        - Цена выхода: ${currentPrice}
        - Маржа: ${trade.amount} USDT
        - Плечо: ${trade.leverage}x
        - История действий по сделке: ${historyStr}
        - Финальная причина закрытия: ${trade.notes || trade.closeReason || 'Не указана'}

        Проанализируй, были ли действия ИИ-агента (удерживать, усреднять, закрывать раньше, двигать SL/TP) правильными на основе итогового финансового результата. Напиши 1-2 предложения жестких практических выводов и советов для себя (на РУССКОМ языке) на случай, если аналогичная ситуация возникнет снова. Извлекай конкретные паттерны: удержание до целей, преждевременный панический выход на шумах, неправильное время DCA, жадность.

        ВЕРНИ СТРОГО JSON ФОРМАТ:
        {
          "lesson": "Конкретный краткий урок для следующей сделки (до 150 символов, на РУССКОМ языке)."
        }
      `;

      const response = await ctx.runAiGeneration({
        priority: 2,
        model: DEFAULT_AI_MODEL,
        contents: [{ role: 'user', parts: [{ text: retrospectivePrompt }] }],
        config: { 
          responseMimeType: "application/json"
        }
      });

      const resObj = (response as any)?.isFallback ? {} : ctx.safeJsonParse(response?.text, {});
      const lesson = resObj.lesson;

      if (!(response as any)?.isFallback && lesson) {
        const dbData = ctx.getCachedDB();
        dbData.retrospectiveMemory = dbData.retrospectiveMemory || [];

        // Push lesson to retrospectiveMemory
        dbData.retrospectiveMemory.push({
          id: `retro_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
          symbol: ctx.cleanSymbol(trade.symbol),
          pnlPercent: pnlPct,
          pnlUsd: trade.pnl || 0,
          actionTaken: trade.notes ? 'AI_AUTO' : 'MANUAL_OR_ENGINE',
          lesson: lesson,
          timestamp: Date.now()
        });

        // Keep last 40 lessons to avoid DB bloat
        if (dbData.retrospectiveMemory.length > 40) {
          dbData.retrospectiveMemory.shift();
        }

        await ctx.flushDB();
        const db = ctx.getDb();
        if (db && !ctx.isFirebaseFirestoreDisabled) {
          ctx.syncToFirebase(dbData).catch(() => {});
        }
        console.log(`[RETROSPECTIVE LEARNING] Created retrospective lesson for ${trade.symbol}: "${lesson}"`);

        // Notify clients to refresh telemetry
        ctx.streamEmitter.emit('signals_updated');
      }

      // Trigger multi-agent performance optimization circuit
      ctx.runNewAIPerformanceOptimizationCircuit(false).catch(err => {
        console.warn('[CIRCUIT OPTIMIZER BACKGROUND TRIGGER ERROR]', err);
      });

      // Trigger canonical quant model adaptive retraining if wired
      if (ctx.onRetrainModel) {
        ctx.onRetrainModel().catch(err => {
          console.warn('[QUANT RETRAIN TRIGGER ERROR]', err);
        });
      }
    } catch (err: any) {
      console.warn(`[RETROSPECTIVE ANALYSIS ERROR]`, err.message || err);
    }
  }

  return {
    onTradeClosedIncremental,
    runRetrospectiveAnalysisBackground
  };
}
