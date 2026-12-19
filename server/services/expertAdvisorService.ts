import { cleanSymbol, findTickerInMap } from '../utils/symbolUtils.ts';
import { safeJsonParse } from '../utils/jsonRepair.ts';
import { normalizeExchangeId } from './activeExchange.ts';
import { DEFAULT_AI_MODEL } from '../config/aiModels.ts';
import { formatPricePrecision } from '../utils/pricePrecision.ts';
import { getUnifiedTradeClosePnl } from '../quant.ts';
import { getCostModel } from './costModel.ts';
import { computeTradeRiskUsd, hasOpenOrUnresolvedRealExposure } from './realRiskGuard.ts';
import { incFunnel } from './funnelCounters.ts';

export interface ExpertAdvisorDependencies {
  getVirtualTrades: () => any[];
  getGlobalSettings: () => any;
  getGlobalCcxtTickers: () => Record<string, any>;
  getGlobalTrueOhlcv: () => Record<string, any>;
  getAiKnowledgeBase: () => any[];
  getVirtualBalance: () => number;
  setVirtualBalance?: (val: number) => void;
  saveBalanceDB?: () => Promise<void> | void;
  readLocalDB: () => any;
  saveTradeDB: (trade: any, immediate?: boolean) => Promise<void>;
  emitSignalsUpdated: () => void;
  sendTelegramMessage: (text: string) => void;
  executeRealCloseOnExchange: (symbol: string, side: 'LONG' | 'SHORT') => Promise<any>;
  executeRealPartialCloseOnExchange: (symbol: string, side: 'LONG' | 'SHORT', ratio: number) => Promise<any>;
  executeRealOpenOnExchange: (symbol: string, side: 'LONG' | 'SHORT', amount: number, leverage: number, stopLoss?: number, takeProfit?: number, options?: { maxNotionalUsd?: number }) => Promise<any>;
  setRealTradeSlTpOnExchange: (symbol: string, side: 'LONG' | 'SHORT', stopLoss?: number, takeProfit?: number) => Promise<boolean>;
  runAiGeneration: (params: any) => Promise<{ text?: string }>;
  commitPaperCloseTx?: (params: { tradeId: string; closeEventId: string; correlationId?: string; closeRatio: number; pnl: number; isFullClose: boolean; tradeUpdates?: any; historyEntry?: any }) => Promise<any>;
  commitPaperDcaTx?: (params: { tradeId: string; dcaAmount: number; updatedTradeFields?: Record<string, any>; historyEntry?: any; correlationId?: string }) => Promise<any>;
  canOpenRealEntry?: (nowTs?: number) => { allowed: boolean; reason?: string };
  sizeAndApproveRealTrade?: (params: { marginUsd: number; leverage: number; slDistFrac: number; openRealTrades: any[]; minNotionalUsd?: number; nowTs?: number }) => { approved: boolean; reason?: string; cappedMarginUsd: number; cappedNotionalUsd: number; maxNotionalUsd: number; perTradeRiskBudgetUsd?: number };
}

function evaluateRealDcaRiskGuard(
  trade: any,
  currentPrice: number,
  desiredDcaAmount: number,
  deps: ExpertAdvisorDependencies
): { allowed: boolean; approvedAmount: number; maxNotionalUsd?: number; reason?: string } {
  const globalSettings = deps.getGlobalSettings?.() || {};
  if (globalSettings?.realRiskGuardEnabled === false) {
    return { allowed: true, approvedAmount: desiredDcaAmount };
  }
  if (!deps.canOpenRealEntry || !deps.sizeAndApproveRealTrade) {
    return { allowed: false, approvedAmount: 0, reason: 'real_guard_dca_unwired' };
  }
  const gate = deps.canOpenRealEntry();
  if (!gate.allowed) {
    return { allowed: false, approvedAmount: 0, reason: gate.reason || 'real_guard_locked' };
  }
  const entryP = Number(trade.entryPrice || currentPrice || 0);
  const slP = Number(trade.stopLoss || 0);
  const slFrac = (entryP > 0 && slP > 0) ? Math.abs(slP - entryP) / entryP : 0.03;
  const openRealTrades = (deps.getVirtualTrades?.() || []).filter(hasOpenOrUnresolvedRealExposure);
  const lev = Math.max(1, Number(trade.leverage || 1));
  const sizing = deps.sizeAndApproveRealTrade({
    marginUsd: desiredDcaAmount,
    leverage: lev,
    slDistFrac: slFrac,
    openRealTrades
  });
  const existingRisk = computeTradeRiskUsd(trade);
  const perTradeCap = sizing.perTradeRiskBudgetUsd ?? Infinity;
  const riskPerDollar = Math.max(0.002, slFrac + 0.002);
  const remainingSingleTradeRisk = Math.max(0, perTradeCap - existingRisk);
  const maxNotionalBySingleTrade = remainingSingleTradeRisk / riskPerDollar;
  const effectiveMaxNotional = Math.min(sizing.cappedNotionalUsd, maxNotionalBySingleTrade);
  const effectiveMargin = Number((effectiveMaxNotional / lev).toFixed(2));
  if (!sizing.approved || effectiveMaxNotional < 5.0 || effectiveMargin < 1.0) {
    return { allowed: false, approvedAmount: 0, reason: sizing.reason || 'real_guard_dca_risk_cap' };
  }
  return {
    allowed: true,
    approvedAmount: Math.min(desiredDcaAmount, effectiveMargin),
    maxNotionalUsd: effectiveMaxNotional
  };
}

/**
 * Deterministic rule-based fallback when AI is unavailable or rate-limited.
 */
export async function executeRuleBasedTradeFallback(
  trade: any,
  currentPrice: number,
  pnlPct: number,
  pnlUsd: number,
  availableBalance: number,
  isQuota: boolean,
  deps: ExpertAdvisorDependencies
): Promise<void> {
  if (!trade || trade.status !== 'OPEN' || trade.isClosing) return;

  // Fallback evaluations must observe the same cadence as successful AI evaluations.
  // Without this marker, HOLD is retried on every scheduler tick and repeatedly persists
  // an unchanged position, starving the main thread with full-database writes.
  trade.lastAiCheck = Date.now();

  const symbol = trade.symbol;
  const isShort = trade.side === 'SHORT';
  const dcaCount = trade.history ? trade.history.filter((h: any) => h.type === 'AVERAGE').length : 0;

  const priceDevPct = trade.entryPrice > 0
    ? ((currentPrice - trade.entryPrice) / trade.entryPrice) * 100
    : 0;

  const isDrawdown = isShort ? priceDevPct >= 1.8 : priceDevPct <= -1.8;

  const cleanSym = cleanSymbol(symbol);
  const globalTrueOhlcv = deps.getGlobalTrueOhlcv();
  const localInds = globalTrueOhlcv[cleanSym] || {};
  const isSarReversal = isShort ? (localInds.isSarBearishFlipped1m || localInds.isSarBearishFlipped15m) : (localInds.isSarBullishFlipped1m || localInds.isSarBullishFlipped15m);
  const isRsiExtreme = isShort ? (localInds.rsi15m >= 68 || localInds.rsi1m >= 70) : (localInds.rsi15m <= 32 || localInds.rsi1m <= 30);

  // 1. RULE-BASED DCA CHECK with Stop Loss Proximity and Margin Cap Guards
  const lastActionTime = (trade as any).lastGridTime || 0;
  const cooldownElapsed = lastActionTime === 0 ? true : (Date.now() - lastActionTime) >= 120000;

  let isPriceInSlZone = false;
  if (trade.stopLoss && trade.stopLoss > 0) {
    if (isShort && currentPrice >= trade.stopLoss * 0.995) {
      isPriceInSlZone = true;
    } else if (!isShort && currentPrice <= trade.stopLoss * 1.005) {
      isPriceInSlZone = true;
    }
  }

  const initialAmount = (trade as any).initialAmount || (trade.history && trade.history[0]?.amount) || trade.amount;
  const maxAllowedAmount = Number((initialAmount * 1.5).toFixed(2));
  const hasMarginRoom = trade.amount < maxAllowedAmount;

  const isDcaAllowed = deps.getGlobalSettings?.()?.isDcaEnabled !== false;
  if (isDcaAllowed && trade.mode === 'AUTO' && isDrawdown && dcaCount < 3 && !isPriceInSlZone && cooldownElapsed && hasMarginRoom) {
    let triggerDca = false;
    if (dcaCount === 0 && (pnlPct <= -8.0 || Math.abs(priceDevPct) >= 1.8)) {
      triggerDca = true;
    } else if (dcaCount === 1 && (pnlPct <= -16.0 || Math.abs(priceDevPct) >= 3.6)) {
      triggerDca = true;
    } else if (dcaCount === 2 && (pnlPct <= -25.0 || Math.abs(priceDevPct) >= 5.5)) {
      triggerDca = true;
    }

    const dcaMult = 0.5;
    let dcaAmount = trade.amount * dcaMult;
    if (trade.amount + dcaAmount > maxAllowedAmount) {
      dcaAmount = Number((maxAllowedAmount - trade.amount).toFixed(2));
    }

    if (triggerDca && dcaAmount >= 1.0 && deps.getVirtualBalance() >= dcaAmount) {
      let dcaPrice = currentPrice;
      const isVirtualDca = !(trade as any).isAutoLearning && !trade.isReal;

      if (trade.isReal) {
        const dcaGuard = evaluateRealDcaRiskGuard(trade, currentPrice, dcaAmount, deps);
        if (!dcaGuard.allowed) {
          console.warn(`[RULE-FALLBACK REAL DCA BLOCKED] ${symbol}: ${dcaGuard.reason}`);
          try { incFunnel('real_risk', dcaGuard.reason || 'real_guard_dca_blocked', symbol); } catch {}
          triggerDca = false;
        } else {
          dcaAmount = dcaGuard.approvedAmount;
          try {
            const resDca = await deps.executeRealOpenOnExchange(
              symbol,
              trade.side,
              dcaAmount,
              trade.leverage,
              undefined,
              undefined,
              dcaGuard.maxNotionalUsd !== undefined ? { maxNotionalUsd: dcaGuard.maxNotionalUsd } : undefined
            );
            if (resDca && resDca.success && resDca.entryPrice) {
              dcaPrice = resDca.entryPrice;
            } else {
              console.warn(`[RULE-FALLBACK DCA SKIPPED] Real DCA failed for ${symbol}:`, resDca?.error);
              triggerDca = false;
            }
          } catch (e: any) {
            console.warn(`[RULE-FALLBACK DCA ERROR] ${symbol}:`, e.message || e);
            triggerDca = false;
          }
        }
      }

      if (triggerDca) {
        const oldEntry = trade.entryPrice;
        const oldAmount = Number(trade.amount || 0);
        const currentCoins = oldAmount / oldEntry;
        const newCoins = dcaAmount / dcaPrice;
        const totalMargin = Number((oldAmount + dcaAmount).toFixed(2));
        const totalCoins = currentCoins + newCoins;
        const newEntryPrice = totalCoins > 0 ? (totalMargin / totalCoins) : oldEntry;
        const nextMargin = Number(((trade.margin ?? oldAmount) + dcaAmount).toFixed(2));

        if (trade.takeProfit) {
          trade.takeProfit = formatPricePrecision(newEntryPrice * (trade.takeProfit / oldEntry));
        }
        if (trade.stopLoss) {
          const ratioSl = formatPricePrecision(newEntryPrice * (trade.stopLoss / oldEntry));
          trade.stopLoss = trade.side === 'LONG'
            ? Math.max(trade.stopLoss, ratioSl)
            : Math.min(trade.stopLoss, ratioSl);
        }
        (trade as any).dcaAveraged = true;
        (trade as any).dcaBreakEvenPrice = formatPricePrecision(newEntryPrice);
        (trade as any).initialAmount = initialAmount;
        if (!(trade as any).initialMargin) (trade as any).initialMargin = initialAmount;
        if (trade.tpStages) {
          trade.tpStages.forEach((stage: any) => {
            stage.targetPrice = formatPricePrecision(newEntryPrice * (stage.targetPrice / oldEntry));
          });
        }

        trade.entryPrice = formatPricePrecision(newEntryPrice);
        trade.amount = totalMargin;
        trade.margin = nextMargin;
        const now = Date.now();
        (trade as any).lastGridTime = now;
        (trade as any).lastAiCheck = now;
        (trade as any).lastAiAction = 'DCA';

        const quotaTag = isQuota ? " [Квант-Режим]" : "";
        trade.aiAdvice = `[Авто-правила Агента №1${quotaTag}] Выполнено усреднение (DCA #${dcaCount + 1}). Вход: $${oldEntry} ➡️ $${trade.entryPrice}. TP смещен к $${trade.takeProfit}.`;

        if (!trade.history) trade.history = [];
        const dcaHistoryEntry = { time: now, type: 'AVERAGE', price: dcaPrice, amount: dcaAmount, margin: dcaAmount, notes: trade.aiAdvice };
        trade.history.push(dcaHistoryEntry);

        if (isVirtualDca) {
          if (deps.commitPaperDcaTx) {
            const tx = await deps.commitPaperDcaTx({
              tradeId: trade.id,
              dcaAmount,
              correlationId: trade.correlationId,
              historyEntry: dcaHistoryEntry,
              updatedTradeFields: {
                entryPrice: trade.entryPrice,
                amount: trade.amount,
                margin: trade.margin,
                initialAmount: trade.initialAmount,
                initialMargin: trade.initialMargin,
                takeProfit: trade.takeProfit,
                stopLoss: trade.stopLoss,
                tpStages: trade.tpStages,
                dcaAveraged: true,
                dcaBreakEvenPrice: trade.dcaBreakEvenPrice,
                lastGridTime: now
              }
            });
            if (tx && tx.success) {
              deps.setVirtualBalance?.(tx.newBalance);
            } else {
              deps.setVirtualBalance?.(Number((deps.getVirtualBalance() - dcaAmount).toFixed(2)));
              await deps.saveBalanceDB?.();
            }
          } else {
            deps.setVirtualBalance?.(Number((deps.getVirtualBalance() - dcaAmount).toFixed(2)));
            await deps.saveBalanceDB?.();
          }
        }

        if (trade.isReal) {
          trade.isExchangeSlTpSynced = false;
          trade.needsSlTpSync = true;
          setTimeout(() => {
            deps.setRealTradeSlTpOnExchange(symbol, trade.side, trade.stopLoss, trade.takeProfit)
              .then(success => {
                if (success) {
                  trade.isExchangeSlTpSynced = true;
                  trade.needsSlTpSync = false;
                  deps.saveTradeDB(trade, true);
                }
              })
              .catch(() => {});
          }, 5000);
        }

        await deps.saveTradeDB(trade, true);
        deps.emitSignalsUpdated();

        const telegramText = `🧑‍💼 <b>ИИ-Ведущий Трейдер${quotaTag}: Усреднение (DCA #${dcaCount + 1})</b>\n\n` +
          `Монета: <b>${trade.symbol}</b>\n` +
          `Новая средняя цена: $${trade.entryPrice}\n` +
          `Новый Take Profit: $${trade.takeProfit}\n` +
          `Маржа увеличена: +$${dcaAmount.toFixed(2)} (Всего: $${trade.amount.toFixed(2)})\n\n` +
          `💬 ${trade.aiAdvice}`;

        try {
          deps.sendTelegramMessage(telegramText);
        } catch (e) {}

        return;
      }
    }
  }

  // 2. RULE-BASED TAKE PROFIT / PARTIAL CLOSE
  // Единый пользовательский запрет распространяется и на watchdog, и на Expert Advisor.
  const isRealPartialCloseAllowed = !trade.isReal || deps.getGlobalSettings?.()?.isAiPartialCloseRealEnabled !== false;
  if (pnlPct >= 8.0 && isRealPartialCloseAllowed) {
    const isStageDone = trade.tpStages && trade.tpStages.some((st: any) => st.executed);
    if (!isStageDone && trade.amount >= 10.0) {
      const ratioToClose = 0.5;
      const closedAmount = Number((trade.amount * ratioToClose).toFixed(2));
      let partialClosePrice = currentPrice;
      let realExecuted = true;

      if (trade.isReal) {
        try {
          const resPc = await deps.executeRealPartialCloseOnExchange(trade.symbol, trade.side, ratioToClose);
          if (resPc && resPc.success && resPc.data) {
            const ord = resPc.data;
            if (ord.average || ord.price) {
              partialClosePrice = ord.average || ord.price;
            }
          } else {
            realExecuted = false;
          }
        } catch (e: any) {
          realExecuted = false;
        }
      }

      if (!trade.isReal || realExecuted) {
        const prevAmount = Number(trade.amount || 0);
        if (!trade.initialAmount) trade.initialAmount = prevAmount;
        if (!trade.initialMargin) trade.initialMargin = Number((trade.margin ?? prevAmount).toFixed(2));

        const costModel = getCostModel(deps.getGlobalSettings?.());
        const partialRes = getUnifiedTradeClosePnl(trade.side, trade.entryPrice, partialClosePrice, closedAmount, trade.leverage || 1, costModel);
        const isVirtualCredit = !(trade as any).isAutoLearning && !trade.isReal;

        trade.amount = Number(Math.max(0, prevAmount - closedAmount).toFixed(2));
        trade.margin = trade.amount;
        const now = Date.now();
        (trade as any).lastAiCheck = now;
        (trade as any).lastAiAction = 'PARTIAL_CLOSE';

        const quotaTag = isQuota ? " [Квант-Режим]" : "";
        trade.aiAdvice = `[Авто-правила Агента №1${quotaTag}] Зафиксировано 50% прибыли при PnL +${pnlPct.toFixed(2)}%. СЛ подтянут в безубыток.`;

        if (!trade.history) trade.history = [];
        const partialEntry = {
          time: now,
          type: 'CLOSE',
          price: partialClosePrice,
          amount: closedAmount,
          realizedPnlUsd: partialRes.pnlUsd,
          creditedOnPartial: isVirtualCredit,
          notes: trade.aiAdvice
        };
        trade.history.push(partialEntry);

        const bePrice = isShort ? formatPricePrecision(trade.entryPrice * 0.999) : formatPricePrecision(trade.entryPrice * 1.001);
        trade.stopLoss = bePrice;
        trade.isProtected = true;

        if (trade.tpStages && trade.tpStages[0]) {
          trade.tpStages[0].executed = true;
        }

        if (isVirtualCredit) {
          if (deps.commitPaperCloseTx) {
            const closeRatioFrac = prevAmount > 0 ? Math.min(1, closedAmount / prevAmount) : ratioToClose;
            const tx = await deps.commitPaperCloseTx({
              tradeId: trade.id,
              closeEventId: `PARTIAL_EA_FB_${trade.id}_${now}`,
              correlationId: trade.correlationId,
              closeRatio: closeRatioFrac,
              pnl: partialRes.pnlUsd,
              isFullClose: false,
              tradeUpdates: {
                amount: trade.amount,
                margin: trade.margin,
                initialAmount: trade.initialAmount,
                initialMargin: trade.initialMargin,
                stopLoss: trade.stopLoss,
                isProtected: true,
                tpStages: trade.tpStages,
                history: trade.history
              }
            });
            if (tx && tx.success) {
              deps.setVirtualBalance?.(tx.newBalance);
            } else {
              deps.setVirtualBalance?.(Number((deps.getVirtualBalance() + closedAmount + partialRes.pnlUsd).toFixed(2)));
              await deps.saveBalanceDB?.();
            }
          } else {
            deps.setVirtualBalance?.(Number((deps.getVirtualBalance() + closedAmount + partialRes.pnlUsd).toFixed(2)));
            await deps.saveBalanceDB?.();
          }
        }

        if (trade.isReal) {
          trade.isExchangeSlTpSynced = false;
          trade.needsSlTpSync = true;
          setTimeout(() => {
            deps.setRealTradeSlTpOnExchange(symbol, trade.side, trade.stopLoss, trade.takeProfit)
              .then(success => {
                if (success) {
                  trade.isExchangeSlTpSynced = true;
                  trade.needsSlTpSync = false;
                  deps.saveTradeDB(trade, true);
                }
              })
              .catch(() => {});
          }, 5000);
        }

        await deps.saveTradeDB(trade, true);
        deps.emitSignalsUpdated();

        const telegramText = `🧑‍💼 <b>ИИ-Ведущий Трейдер${quotaTag}: Частичная фиксация (50%)</b>\n\n` +
          `Монета: <b>${trade.symbol}</b>\n` +
          `Зафиксировано: +$${((closedAmount * pnlPct) / 100).toFixed(2)} (${pnlPct.toFixed(2)}%)\n` +
          `Остаток маржи: $${trade.amount.toFixed(2)}\n` +
          `Стоп-лосс перемещен в безубыток: $${trade.stopLoss}\n\n` +
          `💬 ${trade.aiAdvice}`;

        try {
          deps.sendTelegramMessage(telegramText);
        } catch (e) {}

        return;
      }
    }
  }

  // 3. RULE-BASED EMERGENCY SL/TP ADJUSTMENT
  const oldSl = trade.stopLoss;
  let targetSl = trade.stopLoss;
  let targetTp = trade.takeProfit;
  let adjustReason = '';

  if (pnlPct >= 4.0 && !trade.isProtected) {
    targetSl = isShort ? formatPricePrecision(trade.entryPrice * 0.9995) : formatPricePrecision(trade.entryPrice * 1.0005);
    adjustReason = `Перенос SL в безубыток при PnL +${pnlPct.toFixed(2)}%`;
  } else if (pnlPct <= -12.0 && isSarReversal) {
    targetTp = isShort ? formatPricePrecision(trade.entryPrice * 0.995) : formatPricePrecision(trade.entryPrice * 1.005);
    adjustReason = `Снижение цели TP ближе к точке безубытка из-за локального отскока SAR`;
  }

  if (targetSl !== oldSl || targetTp !== trade.takeProfit) {
    trade.stopLoss = targetSl;
    trade.takeProfit = targetTp;
    if (targetSl !== oldSl) trade.isProtected = true;

    const now = Date.now();
    (trade as any).lastAiCheck = now;
    (trade as any).lastAiAction = 'UPDATE_SL';

    const quotaTag = isQuota ? " [Квант-Режим]" : "";
    const fullAdvice = `[Авто-правила Агента №1${quotaTag}] Уровни скорректированы: ${adjustReason}. SL: ${targetSl}, TP: ${targetTp}.`;
    trade.aiAdvice = fullAdvice;

    if (!trade.history) trade.history = [];
    trade.history.push({ time: now, type: 'ADJUST_SL_TP', price: targetSl, amount: targetTp, notes: fullAdvice });

    if (trade.isReal) {
      deps.setRealTradeSlTpOnExchange(symbol, trade.side, targetSl, targetTp).catch(() => {});
    }

    deps.saveTradeDB(trade);
    deps.emitSignalsUpdated();

    const telegramText = `🧑‍💼 <b>ИИ-Ведущий Трейдер${quotaTag}: Корректировка уровней SL/TP</b>\n\n` +
      `Монета: <b>${trade.symbol}</b>\n` +
      `Стоп-лосс изменен: ${oldSl || 'N/A'} ➡️ <b>${targetSl}</b>\n` +
      `Тейк-профит: <b>${targetTp}</b>\n\n` +
      `💬 ${adjustReason}`;

    try {
      deps.sendTelegramMessage(telegramText);
    } catch (e) {}

    return;
  }

  // 4. RULE-BASED SCALPING TIME-STOP (STAGNATION CHECK)
  const globalSettings = deps.getGlobalSettings?.() || {};
  const enableStagnationTimeout = (globalSettings as any).enableStagnationTimeout ?? (globalSettings as any).exitEnableStagnationTimeout ?? true;
  const configuredStagnationHours = Number((globalSettings as any).timeoutStagnationHours ?? (globalSettings as any).exitTimeoutStagnationHours ?? 8.0);
  const maxStagnationPnlPct = Number((globalSettings as any).maxStagnationPnlPct ?? (globalSettings as any).exitMaxStagnationPnlPct ?? 0.5);
  const tradeAgeHours = (Date.now() - (trade.openTime || (trade as any).createdAt || Date.now())) / (3600 * 1000);
  if (enableStagnationTimeout && trade.mode === 'AUTO' && tradeAgeHours >= configuredStagnationHours && pnlPct <= maxStagnationPnlPct && !(trade as any).manualCloseRequested) {
    (trade as any).manualCloseRequested = true;
    (trade as any).closeReason = `Тайм-стоп скальпинга: позиция в боковике ${tradeAgeHours.toFixed(1)}ч (PnL: ${pnlPct > 0 ? '+' : ''}${pnlPct.toFixed(2)}%). Высвобождение торгового слота.`;
    (trade as any).closeReasonCode = 'TIMEOUT_SAFETY';
    (trade as any).lastAiAction = 'CLOSE';
    const quotaTag = isQuota ? " [Квант-Режим]" : "";
    trade.aiAdvice = `[Авто-правила Агента №1${quotaTag}] Позиция находилась в боковике более ${tradeAgeHours.toFixed(1)}ч. Передана на закрытие по тайм-стопу скальпинга.`;
    deps.sendTelegramMessage(`🧑‍💼 <b>ИИ-Ведущий Трейдер${quotaTag}: Тайм-стоп скальпинга (${trade.symbol})</b>\n\nУдержание: ${tradeAgeHours.toFixed(1)}ч в боковике (PnL: ${pnlPct.toFixed(2)}%)\nПозиция закрывается для освобождения слота.`);
    await deps.saveTradeDB(trade, true);
    deps.emitSignalsUpdated();
    return;
  }

  // 5. DEFAULT RULE-BASED HOLD
  const quotaNote = isQuota ? " [Пауза Gemini / Квант-Защита]" : "";
  trade.aiAdvice = `[Авто-правила Агента №1${quotaNote}] Позиция удерживается (HOLD). PnL: ${pnlPct > 0 ? '+' : ''}${pnlPct.toFixed(2)}%. Защитные механизмы PTTP, Z-Shield и стоп-ордера активны.`;
  deps.saveTradeDB(trade);
  deps.emitSignalsUpdated();
}

/**
 * AI Expert Advisor evaluation cycle
 */
export async function runAiExpertTraderLoop(deps: ExpertAdvisorDependencies): Promise<void> {
  try {
    const globalSettings = deps.getGlobalSettings();
    if (!globalSettings || !(globalSettings as any).isAiExpertTraderEnabled) return;

    const virtualTrades = deps.getVirtualTrades();
    if (!virtualTrades || !Array.isArray(virtualTrades)) return;
    const openTrades = virtualTrades.filter(t => t.status === 'OPEN' && (t.mode === 'AUTO' || t.mode === 'SEMI_AUTO') && !t.isExternal && !t.isExchangeManual);
    if (openTrades.length === 0) return;

    const now = Date.now();
    const checkInterval = (globalSettings as any).aiExpertTraderInterval || 120000;
    const globalCcxtTickers = deps.getGlobalCcxtTickers();
    const aiKnowledgeBase = deps.getAiKnowledgeBase();
    const availableBalance = deps.getVirtualBalance();

    for (const trade of openTrades) {
      if (trade.lastAiCheck && (now - trade.lastAiCheck < checkInterval)) {
        continue;
      }
      if (!trade.lastAiCheck && trade.openTime && (now - trade.openTime < 30000)) {
        continue;
      }

      const ex = normalizeExchangeId(trade.exchange);
      const tickersForEx = globalCcxtTickers[ex] || {};
      const ticker = findTickerInMap(trade.symbol, tickersForEx);
      const tickerPrice = Number(ticker?.last || ticker?.close || 0);
      if (!Number.isFinite(tickerPrice) || tickerPrice <= 0) {
        console.warn(`[AI-EXPERT-TRADER PRICE UNAVAILABLE] ${trade.symbol}: evaluation skipped; entryPrice is not a market quote.`);
        continue;
      }
      const currentPrice = tickerPrice;

      let pnlPct = 0;
      if (trade.entryPrice > 0) {
        if (trade.side === 'LONG') {
          pnlPct = ((currentPrice - trade.entryPrice) / trade.entryPrice) * 100 * trade.leverage;
        } else {
          pnlPct = ((trade.entryPrice - currentPrice) / trade.entryPrice) * 100 * trade.leverage;
        }
      }
      const pnlUsd = (trade.amount * (pnlPct / 100));

      if (pnlPct > ((trade as any).maxReachedPnl || 0)) {
        (trade as any).maxReachedPnl = pnlPct;
      }

      console.log(`[AI-EXPERT-TRADER SYSTEM] Live evaluating ${trade.symbol} (${trade.side}). Current PnL: ${pnlPct.toFixed(2)}%, Entry: ${trade.entryPrice}, Mark: ${currentPrice}`);

      const rules = aiKnowledgeBase.filter(r => {
        if (r.isArchived) return false;
        if (r.agent === 'GENERAL') return true;
        if (trade.side === 'LONG') {
          return r.agent === 'LONG_MANAGER';
        } else {
          return r.agent === 'MANAGER';
        }
      }).map(r => r.text).join('\n');

      const dbDataForMem = deps.readLocalDB();
      const recentMemories = (dbDataForMem.retrospectiveMemory || [])
        .filter((mem: any) => mem.symbol === trade.symbol || mem.symbol === cleanSymbol(trade.symbol))
        .slice(-3);
      const fallbackMemories = recentMemories.length > 0 ? [] : (dbDataForMem.retrospectiveMemory || []).slice(-3);
      const activeMemories = [...recentMemories, ...fallbackMemories];
      const memoryString = activeMemories.length > 0
        ? activeMemories.map((m: any) => `- Сделка по ${m.symbol} (${m.pnlPercent > 0 ? 'Профит' : 'Убыток'} ${m.pnlPercent?.toFixed(1)}%): Решение ${m.actionTaken}. Извлеченные уроки: ${m.lesson}`).join('\n')
        : "Нет накопленных уроков по этой паре. Будь предельно осторожен.";

      const historyStr = (trade.history || []).map((h: any) => `${new Date(h.time).toLocaleTimeString()}: ${h.type} at $${h.price} (amt: ${h.amount})`).join('; ');

      const prompt = `Ты — Ведущий Эксперт-Трейдер (AI Lead Trader), управляющий открытой позицией.
Твоя цель: максимизировать прибыль и жестко контролировать риски.

ДАННЫЕ ПОЗИЦИИ:
- Символ: ${trade.symbol}
- Направление: ${trade.side}
- Точка входа: $${trade.entryPrice}
- Текущая цена: $${currentPrice}
- Плечо: ${trade.leverage}x
- Маржа: $${trade.amount} USDT
- Текущий PnL: ${pnlPct.toFixed(2)}% ($${pnlUsd.toFixed(2)} USDT)
- Максимальный достигнутый PnL: ${((trade as any).maxReachedPnl || pnlPct).toFixed(2)}%
- Stop Loss: $${trade.stopLoss || 'Не установлен'}
- Take Profit: $${trade.takeProfit || 'Не установлен'}
- История действий: ${historyStr || 'Новая позиция'}
- Доступный баланс: $${availableBalance.toFixed(2)} USDT

БАЗА ЗНАНИЙ И ПРАВИЛА:
${rules || 'Стандартные правила квант-риск-менеджмента'}

РЕТРОСПЕКТИВНЫЙ ОПЫТ:
${memoryString}

ВОЗМОЖНЫЕ ДЕЙСТВИЯ (action):
- "HOLD": Удерживать позицию без изменений.
- "CLOSE": Немедленно закрыть позицию по рынку.
- "PARTIAL_CLOSE": Зафиксировать часть позиции (указать partialCloseRatio от 0.1 до 0.9).
- "DCA": Усреднить позицию по текущей цене (указать dcaMultiplier от 0.2 до 1.0).
- "UPDATE_SL": Скорректировать уровни (указать newSl и/или newTp).

ОТВЕТЬ СТРОГО В ФОРМАТЕ JSON:
{
  "action": "HOLD" | "CLOSE" | "PARTIAL_CLOSE" | "DCA" | "UPDATE_SL",
  "advice": "Развернутый профессиональный анализ и обоснование решения на русском языке",
  "newSl": number | null,
  "newTp": number | null,
  "partialCloseRatio": number | null,
  "dcaMultiplier": number | null,
  "reasonCategory": "PROFIT_SECURED" | "TREND_REVERSAL" | "INVALIDATION" | "VOLATILITY_EXPANSION" | "AVERAGING_LOGIC" | "NOISE_EXCLUSION"
}`;

      try {
        const aiResponse = await deps.runAiGeneration({
          priority: 3,
          model: DEFAULT_AI_MODEL,
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          config: { responseMimeType: "application/json" }
        });

        if ((aiResponse as any)?.isFallback) {
          await executeRuleBasedTradeFallback(trade, currentPrice, pnlPct, pnlUsd, deps.getVirtualBalance(), true, deps);
          continue;
        }

        const result = safeJsonParse(aiResponse.text, { action: "HOLD", advice: "Позиция удерживается в рамках тренда." });

        trade.lastAiCheck = now;
        trade.aiAdvice = result.advice || "Позиция сопровождается ИИ.";

        if (trade.mode === 'AUTO') {
          if (result.action === 'UPDATE_SL' && (result.newSl || result.newTp)) {
            const oldSl = trade.stopLoss;
            const oldTp = trade.takeProfit;
            const isShort = trade.side === 'SHORT';
            let updatedAnyLevel = false;

            if (typeof result.newSl === 'number' && Number.isFinite(result.newSl) && result.newSl > 0) {
              const candidateSl = formatPricePrecision(result.newSl);
              const isValidSide = isShort ? candidateSl > currentPrice : candidateSl < currentPrice;
              const slDistFromEntry = trade.entryPrice > 0 ? Math.abs(candidateSl - trade.entryPrice) / trade.entryPrice : 1;
              const isNotWideningExisting = !oldSl || oldSl <= 0 || (isShort ? candidateSl <= oldSl : candidateSl >= oldSl);
              if (isValidSide && (isNotWideningExisting || slDistFromEntry <= 0.025)) {
                trade.stopLoss = candidateSl;
                updatedAnyLevel = true;
                if (isShort ? candidateSl <= trade.entryPrice : candidateSl >= trade.entryPrice) {
                  trade.isProtected = true;
                }
              }
            }

            if (typeof result.newTp === 'number' && Number.isFinite(result.newTp) && result.newTp > 0) {
              const candidateTp = formatPricePrecision(result.newTp);
              const isValidSide = isShort ? candidateTp < currentPrice : candidateTp > currentPrice;
              const tpDistFromEntry = trade.entryPrice > 0 ? Math.abs(candidateTp - trade.entryPrice) / trade.entryPrice : 1;
              if (isValidSide && tpDistFromEntry <= 0.25) {
                trade.takeProfit = candidateTp;
                updatedAnyLevel = true;
              }
            }

            if (updatedAnyLevel) {
              (trade as any).lastAiAction = 'UPDATE_SL';
              if (!trade.history) trade.history = [];
              trade.history.push({ time: now, type: 'ADJUST_SL_TP', price: trade.stopLoss, amount: trade.takeProfit, notes: result.advice });

              if (trade.isReal) {
                deps.setRealTradeSlTpOnExchange(trade.symbol, trade.side, trade.stopLoss, trade.takeProfit).catch(() => {});
              }

              const telegramText = `🧑‍💼 <b>ИИ-Ведущий Трейдер: Корректировка SL/TP (${trade.symbol})</b>\n\n` +
                `Стоп-лосс: ${oldSl || 'N/A'} ➡️ <b>${trade.stopLoss}</b>\n` +
                `Тейк-профит: ${oldTp || 'N/A'} ➡️ <b>${trade.takeProfit}</b>\n\n` +
                `💬 ${result.advice}`;
              deps.sendTelegramMessage(telegramText);
            }
          } else if (result.action === 'PARTIAL_CLOSE' && result.partialCloseRatio && trade.amount >= 5.0 && (!trade.isReal || globalSettings.isAiPartialCloseRealEnabled !== false)) {
            const ratioToClose = Math.min(0.9, Math.max(0.1, Number(result.partialCloseRatio)));
            const closedAmount = Number((trade.amount * ratioToClose).toFixed(2));
            if (closedAmount >= 1.0) {
              let partialClosePrice = currentPrice;
              let realExecuted = true;
              if (trade.isReal) {
                try {
                  const resPc = await deps.executeRealPartialCloseOnExchange(trade.symbol, trade.side, ratioToClose);
                  if (resPc && resPc.success) {
                    const ord = resPc.data;
                    if (ord && (ord.average || ord.price)) {
                      partialClosePrice = ord.average || ord.price;
                    }
                  } else {
                    realExecuted = false;
                  }
                } catch {
                  realExecuted = false;
                }
              }

              if (!trade.isReal || realExecuted) {
                const prevAmount = Number(trade.amount || 0);
                if (!trade.initialAmount) trade.initialAmount = prevAmount;
                if (!trade.initialMargin) trade.initialMargin = Number((trade.margin ?? prevAmount).toFixed(2));

                const costModel = getCostModel(globalSettings);
                const partialRes = getUnifiedTradeClosePnl(trade.side, trade.entryPrice, partialClosePrice, closedAmount, trade.leverage || 1, costModel);
                const isVirtualCredit = !(trade as any).isAutoLearning && !trade.isReal;

                trade.amount = Number(Math.max(0, prevAmount - closedAmount).toFixed(2));
                trade.margin = trade.amount;
                (trade as any).lastAiAction = 'PARTIAL_CLOSE';

                if (pnlPct > 1.0 && !trade.isProtected) {
                  trade.stopLoss = trade.side === 'SHORT'
                    ? formatPricePrecision(trade.entryPrice * 0.999)
                    : formatPricePrecision(trade.entryPrice * 1.001);
                  trade.isProtected = true;
                }

                if (!trade.history) trade.history = [];
                trade.history.push({
                  time: now,
                  type: 'CLOSE',
                  price: partialClosePrice,
                  amount: closedAmount,
                  realizedPnlUsd: partialRes.pnlUsd,
                  creditedOnPartial: isVirtualCredit,
                  notes: result.advice
                });

                if (isVirtualCredit) {
                  if (deps.commitPaperCloseTx) {
                    const tx = await deps.commitPaperCloseTx({
                      tradeId: trade.id,
                      closeEventId: `PARTIAL_AI_${trade.id}_${now}`,
                      correlationId: trade.correlationId,
                      closeRatio: prevAmount > 0 ? Math.min(1, closedAmount / prevAmount) : ratioToClose,
                      pnl: partialRes.pnlUsd,
                      isFullClose: false,
                      tradeUpdates: {
                        amount: trade.amount,
                        margin: trade.margin,
                        initialAmount: trade.initialAmount,
                        initialMargin: trade.initialMargin,
                        stopLoss: trade.stopLoss,
                        isProtected: trade.isProtected,
                        history: trade.history
                      }
                    });
                    if (tx && tx.success) {
                      deps.setVirtualBalance?.(tx.newBalance);
                    } else {
                      deps.setVirtualBalance?.(Number((deps.getVirtualBalance() + closedAmount + partialRes.pnlUsd).toFixed(2)));
                      await deps.saveBalanceDB?.();
                    }
                  } else {
                    deps.setVirtualBalance?.(Number((deps.getVirtualBalance() + closedAmount + partialRes.pnlUsd).toFixed(2)));
                    await deps.saveBalanceDB?.();
                  }
                }

                if (trade.isReal && trade.stopLoss) {
                  deps.setRealTradeSlTpOnExchange(trade.symbol, trade.side, trade.stopLoss, trade.takeProfit).catch(() => {});
                }

                deps.sendTelegramMessage(`🧑‍💼 <b>ИИ-Ведущий Трейдер: Частичная фиксация ${(ratioToClose * 100).toFixed(0)}% (${trade.symbol})</b>\n\nЗакрыто маржи: $${closedAmount.toFixed(2)} (PnL: ${partialRes.pnlUsd >= 0 ? '+' : ''}$${partialRes.pnlUsd.toFixed(2)})\nОстаток: $${trade.amount.toFixed(2)}\n\n💬 ${result.advice}`);
              }
            }
          } else if (result.action === 'DCA' && result.dcaMultiplier && (globalSettings as any)?.isDcaEnabled !== false) {
            const isShort = trade.side === 'SHORT';
            const dcaCount = (trade.history || []).filter((h: any) => h.type === 'AVERAGE').length;
            const lastActionTime = (trade as any).lastGridTime || 0;
            const cooldownElapsed = lastActionTime === 0 ? true : (now - lastActionTime) >= 120000;
            const isPriceInSlZone = Boolean(
              trade.stopLoss && trade.stopLoss > 0 &&
              ((isShort && currentPrice >= trade.stopLoss * 0.995) || (!isShort && currentPrice <= trade.stopLoss * 1.005))
            );
            const initialAmount = (trade as any).initialAmount || (trade.history && trade.history[0]?.amount) || trade.amount;
            const maxAllowedAmount = Number((initialAmount * 1.5).toFixed(2));
            const roomLeft = Number(Math.max(0, maxAllowedAmount - trade.amount).toFixed(2));
            const dcaMult = Math.min(1.0, Math.max(0.2, Number(result.dcaMultiplier)));
            const dcaAmount = Number(Math.min(trade.amount * dcaMult, roomLeft).toFixed(2));
            const liveBal = deps.getVirtualBalance();
            const isVirtualDca = !(trade as any).isAutoLearning && !trade.isReal;

            if (dcaCount < 3 && cooldownElapsed && !isPriceInSlZone && dcaAmount >= 1.0 && (!isVirtualDca || liveBal >= dcaAmount)) {
              let effectiveDcaAmount = dcaAmount;
              let dcaPrice = currentPrice;
              let executedReal = true;
              if (trade.isReal) {
                const dcaGuard = evaluateRealDcaRiskGuard(trade, currentPrice, effectiveDcaAmount, deps);
                if (!dcaGuard.allowed) {
                  console.warn(`[AI EXPERT REAL DCA BLOCKED] ${trade.symbol}: ${dcaGuard.reason}`);
                  try { incFunnel('real_risk', dcaGuard.reason || 'real_guard_dca_blocked', trade.symbol); } catch {}
                  executedReal = false;
                } else {
                  effectiveDcaAmount = dcaGuard.approvedAmount;
                  try {
                    const res = await deps.executeRealOpenOnExchange(
                      trade.symbol,
                      trade.side,
                      effectiveDcaAmount,
                      trade.leverage,
                      undefined,
                      undefined,
                      dcaGuard.maxNotionalUsd !== undefined ? { maxNotionalUsd: dcaGuard.maxNotionalUsd } : undefined
                    );
                    if (res && res.success && res.entryPrice) dcaPrice = res.entryPrice;
                    else executedReal = false;
                  } catch { executedReal = false; }
                }
              }
              if (!trade.isReal || executedReal) {
                const oldEntry = trade.entryPrice;
                const oldAmount = Number(trade.amount || 0);
                const totalMargin = Number((oldAmount + effectiveDcaAmount).toFixed(2));
                const totalCoins = (oldAmount / oldEntry) + (effectiveDcaAmount / dcaPrice);
                const newEntry = totalCoins > 0 ? (totalMargin / totalCoins) : oldEntry;
                const nextMargin = Number(((trade.margin ?? oldAmount) + effectiveDcaAmount).toFixed(2));

                trade.entryPrice = formatPricePrecision(newEntry);
                trade.amount = totalMargin;
                trade.margin = nextMargin;
                (trade as any).initialAmount = initialAmount;
                if (!(trade as any).initialMargin) (trade as any).initialMargin = initialAmount;
                (trade as any).dcaAveraged = true;
                (trade as any).dcaBreakEvenPrice = trade.entryPrice;
                (trade as any).lastGridTime = now;
                (trade as any).lastAiAction = 'DCA';

                if (trade.takeProfit) {
                  trade.takeProfit = formatPricePrecision(trade.entryPrice * (trade.takeProfit / oldEntry));
                }
                if (trade.stopLoss) {
                  const ratioSl = formatPricePrecision(trade.entryPrice * (trade.stopLoss / oldEntry));
                  trade.stopLoss = trade.side === 'LONG'
                    ? Math.max(trade.stopLoss, ratioSl)
                    : Math.min(trade.stopLoss, ratioSl);
                }
                if (trade.tpStages) {
                  trade.tpStages.forEach((stage: any) => {
                    if (stage.targetPrice) {
                      stage.targetPrice = formatPricePrecision(trade.entryPrice * (stage.targetPrice / oldEntry));
                    }
                  });
                }

                if (!trade.history) trade.history = [];
                const dcaHistoryEntry = { time: now, type: 'AVERAGE', price: dcaPrice, amount: effectiveDcaAmount, margin: effectiveDcaAmount, notes: result.advice };
                trade.history.push(dcaHistoryEntry);

                if (isVirtualDca) {
                  if (deps.commitPaperDcaTx) {
                    const tx = await deps.commitPaperDcaTx({
                      tradeId: trade.id,
                      dcaAmount: effectiveDcaAmount,
                      correlationId: trade.correlationId,
                      historyEntry: dcaHistoryEntry,
                      updatedTradeFields: {
                        entryPrice: trade.entryPrice,
                        amount: trade.amount,
                        margin: trade.margin,
                        initialAmount: trade.initialAmount,
                        initialMargin: trade.initialMargin,
                        takeProfit: trade.takeProfit,
                        stopLoss: trade.stopLoss,
                        tpStages: trade.tpStages,
                        dcaAveraged: true,
                        dcaBreakEvenPrice: trade.dcaBreakEvenPrice,
                        lastGridTime: now
                      }
                    });
                    if (tx && tx.success) {
                      deps.setVirtualBalance?.(tx.newBalance);
                    } else {
                      deps.setVirtualBalance?.(Number((liveBal - effectiveDcaAmount).toFixed(2)));
                      await deps.saveBalanceDB?.();
                    }
                  } else {
                    deps.setVirtualBalance?.(Number((liveBal - effectiveDcaAmount).toFixed(2)));
                    await deps.saveBalanceDB?.();
                  }
                }

                if (trade.isReal) {
                  deps.setRealTradeSlTpOnExchange(trade.symbol, trade.side, trade.stopLoss, trade.takeProfit).catch(() => {});
                }

                deps.sendTelegramMessage(`🧑‍💼 <b>ИИ-Ведущий Трейдер: Усреднение DCA (${trade.symbol})</b>\n\nДобавлено: $${effectiveDcaAmount} USDT\nНовая точка входа: $${trade.entryPrice}\n\n💬 ${result.advice}`);
              }
            }
          } else if (result.action === 'CLOSE') {
            (trade as any).manualCloseRequested = true;
            (trade as any).closeReason = result.advice || 'Закрытие по рекомендации ИИ-Ведущего Трейдера';
            (trade as any).closeReasonCode = 'TIMEOUT_SAFETY';
            (trade as any).lastAiAction = 'CLOSE';
            deps.sendTelegramMessage(`🧑‍💼 <b>ИИ-Ведущий Трейдер: Сигнал на закрытие позиции (${trade.symbol})</b>\n\n💬 ${result.advice}`);
          }
        }

        await deps.saveTradeDB(trade);
        deps.emitSignalsUpdated();

      } catch (err: any) {
        const isQuota = err?.message?.includes("429") || err?.message?.includes("quota") || err?.message?.includes("Too Many");
        if (!isQuota) {
          console.warn(`[AI-EXPERT-TRADER MODULE EVAL ERROR] ${trade.symbol}:`, err.message || err);
        }
        await executeRuleBasedTradeFallback(trade, currentPrice, pnlPct, pnlUsd, deps.getVirtualBalance(), isQuota, deps);
      }
    }
  } catch (e: any) {
    console.error(`[AI-EXPERT-TRADER CORE ERROR]`, e.getStack ? e.getStack() : e.message);
  }
}
