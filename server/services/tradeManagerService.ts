import { manageActiveTrades, VirtualTradeEngineDependencies } from './virtualTradeEngine.ts';
import { getUnifiedTradeClosePnl } from '../quant.ts';
import { getCostModel, getShadowTakerCostModel } from './costModel.ts';
import { applyPendingGapsToOpenTrades, recordGap, getRecordedGaps } from './heartbeatService.ts';
import { PROCESS_STARTED_AT } from './buildInfo.ts';
import {
  normalizeOrderId,
  ORDER_OUTCOME_UNKNOWN,
  validateConfirmedFullCloseResult
} from './realTradeEngine.ts';
import { hasOpenOrUnresolvedRealExposure } from './realRiskGuard.ts';
import {
  aggregateRealTradeClosePnl,
  createActualOrEstimatedCloseEventPnl,
  sanitizeActualExecutionEvidence,
  sanitizeEntryExecutionForTrade
} from './actualFillSettlement.ts';

function sanitizeCloseError(err: unknown): string | undefined {
  if (err === undefined || err === null) return undefined;
  let msg: string;
  if (typeof err === 'string') {
    msg = err;
  } else if (err instanceof Error) {
    msg = err.message || err.name;
  } else if (typeof err === 'object') {
    const candidate = (err as any).message ?? (err as any).error ?? (err as any).reason;
    msg = typeof candidate === 'string' ? candidate : '[error object]';
  } else {
    msg = String(err);
  }
  const trimmed = msg.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 500) : undefined;
}

let hasCheckedEstimatedRestartGap = false;

export function resetEstimatedRestartGapForTest(): void {
  hasCheckedEstimatedRestartGap = false;
}

export interface TradeManagerServiceDependencies {
  getVirtualTrades: () => any[];
  getGlobalSettings: () => any;
  getGlobalCcxtTickers: () => Record<string, any>;
  getWsTickers: () => Record<string, any>;
  getGlobalTrueOhlcv: () => Record<string, any>;
  getGlobalMarketPulse: () => { sentiment: string; bias: number };
  getAiKnowledgeBase: () => any[];
  getCcxtClient: (config: any) => any;
  getPublicExchange?: () => any;
  executeWithRetry: (fn: () => Promise<any>, desc: string, retries?: number, initialDelay?: number) => Promise<any>;
  saveTradeDB: (trade: any, immediate?: boolean) => Promise<void>;
  saveBalanceDB: () => void;
  saveKnowledgeDB: (rule: any) => void;
  sendTelegramMessage: (text: string) => void;
  emitSignalsUpdated: () => void;
  executeRealCloseOnExchange: (symbol: string, side: 'LONG' | 'SHORT', options?: { closeAttemptId?: string; correlationId?: string; requestedContracts?: number }) => Promise<any>;
  executeRealPartialCloseOnExchange: (symbol: string, side: 'LONG' | 'SHORT', ratio: number, options?: { closeAttemptId?: string; correlationId?: string; requestedContracts?: number }) => Promise<any>;
  executeRealOpenOnExchange: (symbol: string, side: 'LONG' | 'SHORT', amount: number, leverage: number, stopLoss?: number, takeProfit?: number, options?: { maxNotionalUsd?: number }) => Promise<any>;
  setRealTradeSlTpOnExchange: (symbol: string, side: 'LONG' | 'SHORT', stopLoss?: number, takeProfit?: number) => Promise<boolean>;
  runAiGeneration: (params: any) => Promise<{ text?: string }>;
  fetchGapCandles?: (exchange: any, symbol: string, fromTs: number, toTs: number) => Promise<any>;
  WEEX_HEADERS?: Record<string, string>;
  getVirtualBalance?: () => number;
  setVirtualBalance?: (val: number) => void;
  getStartOfDayBalance?: () => number;
  setStartOfDayBalance?: (val: number) => void;
  getStartOfDayRealBalance?: () => number;
  setStartOfDayRealBalance?: (val: number) => void;
  getStartOfWeekBalance?: () => number;
  setStartOfWeekBalance?: (val: number) => void;
  getIsCircuitBreakerActive?: () => boolean;
  setIsCircuitBreakerActive?: (val: boolean) => void;
  isRealRiskGuardLocked?: () => boolean;
  onRealBalanceSample?: (equityUsd: number, nowTs?: number) => { tripped: boolean; drawdownPct: number; reason?: string } | void;
  canOpenRealEntry?: (nowTs?: number) => { allowed: boolean; reason?: string };
  sizeAndApproveRealTrade?: (params: { marginUsd: number; leverage: number; slDistFrac: number; openRealTrades: any[]; minNotionalUsd?: number; nowTs?: number }) => { approved: boolean; reason?: string; cappedMarginUsd: number; cappedNotionalUsd: number; maxNotionalUsd: number };
  getRealPositionsCache?: () => { data: any[]; lastUpdated: number };
  getApiHealth?: () => Record<string, any>;
  commitPaperCloseTx?: (params: { tradeId: string; closeEventId: string; correlationId?: string; closeRatio: number; pnl: number; isFullClose: boolean; tradeUpdates?: any; historyEntry?: any }) => Promise<any>;
  commitPaperDcaTx?: (params: { tradeId: string; dcaAmount: number; updatedTradeFields?: Record<string, any>; historyEntry?: any; correlationId?: string }) => Promise<any>;
}

export class TradeManagerService {
  private deps: TradeManagerServiceDependencies;
  private virtualBalance: number = 500;
  private startOfDayBalance: number = 500;
  private startOfDayRealBalance: number = 0;
  private startOfWeekBalance: number = 500;
  private isCircuitBreakerActive: boolean = false;
  private lastDayCheck: string = new Date().toISOString().split('T')[0];
  private cachedRealBalanceResult: any = null;
  private lastRealBalanceFetchTime: number = 0;
  private lastRealBalanceResultWasFresh: boolean = false;
  private lastRealBalanceFallbackReason: 'none' | 'rate_limit_429' | 'error' | 'ttl_cache' | 'force_throttle' = 'none';
  private lastExchangeRateLimitTime: number = 0;

  constructor(deps: TradeManagerServiceDependencies, initialValues?: {
    virtualBalance?: number;
    startOfDayBalance?: number;
    startOfDayRealBalance?: number;
    startOfWeekBalance?: number;
  }) {
    this.deps = deps;
    if (initialValues) {
      if (typeof initialValues.virtualBalance === 'number') this.virtualBalance = initialValues.virtualBalance;
      if (typeof initialValues.startOfDayBalance === 'number') this.startOfDayBalance = initialValues.startOfDayBalance;
      if (typeof initialValues.startOfDayRealBalance === 'number') this.startOfDayRealBalance = initialValues.startOfDayRealBalance;
      if (typeof initialValues.startOfWeekBalance === 'number') this.startOfWeekBalance = initialValues.startOfWeekBalance;
    }
  }

  public getVirtualBalance(): number {
    if (this.deps.getVirtualBalance) {
      return this.deps.getVirtualBalance();
    }
    return this.virtualBalance;
  }

  public setVirtualBalance(val: number): void {
    this.virtualBalance = val;
    if (this.deps.setVirtualBalance) {
      this.deps.setVirtualBalance(val);
    }
  }

  public getStartOfDayBalance(): number {
    if (this.deps.getStartOfDayBalance) {
      return this.deps.getStartOfDayBalance();
    }
    return this.startOfDayBalance;
  }

  public setStartOfDayBalance(val: number): void {
    this.startOfDayBalance = val;
    if (this.deps.setStartOfDayBalance) {
      this.deps.setStartOfDayBalance(val);
    }
  }

  public getStartOfDayRealBalance(): number {
    if (this.deps.getStartOfDayRealBalance) {
      return this.deps.getStartOfDayRealBalance();
    }
    return this.startOfDayRealBalance;
  }

  public setStartOfDayRealBalance(val: number): void {
    this.startOfDayRealBalance = val;
    if (this.deps.setStartOfDayRealBalance) {
      this.deps.setStartOfDayRealBalance(val);
    }
  }

  public getStartOfWeekBalance(): number {
    if (this.deps.getStartOfWeekBalance) {
      return this.deps.getStartOfWeekBalance();
    }
    return this.startOfWeekBalance;
  }

  public setStartOfWeekBalance(val: number): void {
    this.startOfWeekBalance = val;
    if (this.deps.setStartOfWeekBalance) {
      this.deps.setStartOfWeekBalance(val);
    }
  }

  public getIsCircuitBreakerActive(): boolean {
    if (this.deps.getIsCircuitBreakerActive) {
      return this.deps.getIsCircuitBreakerActive();
    }
    return this.isCircuitBreakerActive;
  }

  public setIsCircuitBreakerActive(val: boolean): void {
    this.isCircuitBreakerActive = val;
    if (this.deps.setIsCircuitBreakerActive) {
      this.deps.setIsCircuitBreakerActive(val);
    }
  }

  public recordRateLimitHit(): void {
    this.lastExchangeRateLimitTime = Date.now();
  }

  public getLastRealBalanceFetchInfo(): {
    fetchedAt: number;
    isFresh: boolean;
    usedFallbackCache: boolean;
    fallbackReason: 'none' | 'rate_limit_429' | 'error' | 'ttl_cache' | 'force_throttle';
  } {
    return {
      fetchedAt: this.lastRealBalanceFetchTime,
      isFresh: this.lastRealBalanceResultWasFresh,
      usedFallbackCache: !this.lastRealBalanceResultWasFresh && this.cachedRealBalanceResult !== null,
      fallbackReason: this.lastRealBalanceFallbackReason
    };
  }

  public async fetchCachedRealBalance(client: any, type: string, force = false, desc = 'fetchBalance'): Promise<any> {
    const now = Date.now();
    
    // Если биржа вернула 429 в течение последних 5 минут, не трогаем ее API во избежание блокировки ключей
    if (now - this.lastExchangeRateLimitTime < 300000) {
      this.lastRealBalanceResultWasFresh = false;
      this.lastRealBalanceFallbackReason = 'rate_limit_429';
      if (this.cachedRealBalanceResult) {
        console.log(`[BALANCE CACHE] Биржа временно на паузе после лимита (429), тихо возвращаем кэшированный баланс.`);
        return this.cachedRealBalanceResult;
      }
      console.log(`[BALANCE CACHE] Биржа на паузе после лимита (429), кэша нет, возвращаем null.`);
      return null;
    }

    const isWeex = client && (client.id === 'weex' || (client.constructor && client.constructor.name && client.constructor.name.toLowerCase().includes('weex')));
    // Кэшируем на 120 секунд для Weex и на 45 секунд для остальных бирж по умолчанию
    const cacheDuration = isWeex ? 120000 : 45000;
    if (!force && this.cachedRealBalanceResult && (now - this.lastRealBalanceFetchTime < cacheDuration)) {
      this.lastRealBalanceResultWasFresh = false;
      this.lastRealBalanceFallbackReason = 'ttl_cache';
      return this.cachedRealBalanceResult;
    }
    // Защита от слишком частых force-запросов (минимум 10 секунд между запросами на получение фактического баланса)
    if (force && this.cachedRealBalanceResult && (now - this.lastRealBalanceFetchTime < 10000)) {
      this.lastRealBalanceResultWasFresh = false;
      this.lastRealBalanceFallbackReason = 'force_throttle';
      return this.cachedRealBalanceResult;
    }
    
    try {
      const balance = await this.deps.executeWithRetry(
        () => client.fetchBalance({ type }),
        desc,
        1 // Для баланса делаем максимум 1 попытку во избежание спама
      );
      if (balance) {
        this.cachedRealBalanceResult = balance;
        this.lastRealBalanceFetchTime = Date.now();
        this.lastRealBalanceResultWasFresh = true;
        this.lastRealBalanceFallbackReason = 'none';
      } else {
        this.lastRealBalanceResultWasFresh = false;
      }
      return balance;
    } catch (err: any) {
      this.lastRealBalanceResultWasFresh = false;
      this.lastRealBalanceFallbackReason = 'error';
      if (this.cachedRealBalanceResult) {
        console.log(`[BALANCE CACHE] Запрос fetchBalance не удался (${err.message || err}), тихо возвращаем закэшированный баланс.`);
        return this.cachedRealBalanceResult;
      }
      throw err;
    }
  }

  public checkDailyReset(): void {
    const today = new Date().toISOString().split('T')[0];
    if (today !== this.lastDayCheck) {
       this.setStartOfDayBalance(this.getVirtualBalance());
       this.setStartOfDayRealBalance(0);
       if (!this.deps.isRealRiskGuardLocked?.()) {
         this.setIsCircuitBreakerActive(false);
       }
       this.lastDayCheck = today;
       this.deps.saveBalanceDB();
    }
  }

  public async triggerCircuitBreaker(reason: string): Promise<void> {
    if (this.isCircuitBreakerActive) return;
    this.isCircuitBreakerActive = true;
    console.log(`[CIRCUIT BREAKER] 🛑 TRIGGERED: ${reason}`);

    const virtualTrades = this.deps.getVirtualTrades();
    const hasOpenReal = Array.isArray(virtualTrades) && virtualTrades.some(hasOpenOrUnresolvedRealExposure);
    const isRealDrawdown = reason.toLowerCase().includes('real') || reason.toLowerCase().includes('реальн');
    const alertText = isRealDrawdown
      ? `💥 <b>CRITICAL CIRCUIT BREAKER TRIGGERED!</b>\n\nReason: ${reason}\n\nActions taken:\n1. Attempting market-close of active REAL positions (virtual paper positions bypass this to protect simulator training).\n2. Sanctioned open orders on the exchange are being canceled.\n3. Trading has been completely locked until the daily reset.`
      : (hasOpenReal
        ? `💥 <b>CRITICAL CIRCUIT BREAKER TRIGGERED!</b>\n\nReason: ${reason}\n\nActions taken:\n1. Active paper positions are closed; attempting confirmed market-close for active REAL positions.\n2. Sanctioned open orders on the exchange are being canceled.\n3. Trading has been completely locked until the daily reset.`
        : `💥 <b>CRITICAL CIRCUIT BREAKER TRIGGERED!</b>\n\nReason: ${reason}\n\nActions taken:\n1. All active paper positions have been forcibly closed.\n2. All limit and DCA grid orders on the exchange are being canceled.\n3. Trading has been completely locked until the daily reset.`);
    this.deps.sendTelegramMessage(alertText);

    // 1. Force close paper positions ONLY (NEVER mark real positions CLOSED pre-confirmation!)
    const currentSettings = this.deps.getGlobalSettings ? this.deps.getGlobalSettings() : {};
    for (const t of virtualTrades) {
      if (t.status === 'OPEN') {
        if (t.isReal) {
          continue;
        }

        // Если включен режим виртуального баланса и автопилот, виртуальные позиции никогда не закрываются брейкером
        if (currentSettings?.isAutopilotEnabled && currentSettings?.tradingMode === 'virtual' && !t.isReal) {
           console.log(`[CB] Пропуск принудительного закрытия для виртуальной сделки ${t.symbol}: активен режим виртуального баланса и автопилот.`);
           continue;
        }

        // АДДИТИВНО: Проверяем, если просадка была спровоцирована реальным аккаунтом,
        // мы НЕ трогаем виртуальные/обучающиеся сделки, чтобы не искажать симулятор и RL-обучение.
        if (isRealDrawdown && !t.isReal) {
           console.log(`[CB] Пропуск принудительного закрытия для виртуальной сделки ${t.symbol}, т.к. брейкер вызван просадкой РЕАЛЬНОГО баланса.`);
           continue;
        }

        if (t.isAutoLearning) {
           console.log(`[CB] Пропуск принудительного закрытия для AUTO-LEARNING сделки ${t.symbol} для защиты данных обучения с подкреплением.`);
           continue;
        }

        t.status = 'CLOSED';
        const lastPrice = t.currentPrice || t.entryPrice;
        t.closePrice = lastPrice;
        t.closeTime = Date.now();

        const costModel = getCostModel(this.deps.getGlobalSettings());
        const takerCostModel = getShadowTakerCostModel(costModel);
        const { pnlUsd, grossPnlUsd, feeUsd, slippageUsd, leveragedPct } = getUnifiedTradeClosePnl(t.side, t.entryPrice, lastPrice, t.amount || 0, t.leverage || 1, costModel);
        const takerRes = getUnifiedTradeClosePnl(t.side, t.entryPrice, lastPrice, t.amount || 0, t.leverage || 1, takerCostModel);
        t.pnl = pnlUsd;
        t.pnlPercent = (t.amount || 0) > 0 ? (t.pnl / t.amount) * 100 : Math.max(-100, leveragedPct);
        t.grossPnlUsd = grossPnlUsd;
        t.feeUsd = feeUsd;
        t.slippageUsd = slippageUsd;
        t.costModelVersion = costModel.version || 2;
        t.netPnlTakerFeeUsd = Number(takerRes.pnlUsd.toFixed(6));
        t.netPnlTakerFee = (t.amount || 0) > 0 ? Number(((takerRes.pnlUsd / t.amount) * 100).toFixed(4)) : Number(Math.max(-100, takerRes.pnlPercent).toFixed(4));

        t.closeReason = `Forced close by Circuit Breaker: ${reason}`;
        t.notes = t.closeReason;
        this.deps.saveTradeDB(t);
      }
    }

    // 2. Fail-closed force close for sanctioned open REAL positions via canonical close engine (NO direct createOrder!)
    const confirmedRealSymbols: string[] = [];
    const unknownRealSymbols: string[] = [];
    const notExecutedRealSymbols: string[] = [];

    const sanctionedRealTrades = Array.isArray(virtualTrades)
      ? virtualTrades.filter(
          (t: any) =>
            t &&
            t.status === 'OPEN' &&
            t.isReal &&
            !t.isExternal &&
            !t.isExchangeManual &&
            t.mode !== 'EXTERNAL' &&
            !t.id?.toString().includes('-external')
        )
      : [];

    for (const t of sanctionedRealTrades) {
      sanitizeEntryExecutionForTrade(t);
      if (t.closeState === 'PENDING') {
        t.closeState = 'OPEN_UNKNOWN';
        t.needsReconciliation = true;
        t.closeNeedsReconciliation = true;
        if (!t.closeReason) {
          t.closeReason = 'PENDING_CLOSE_REQUIRES_RECONCILIATION';
        }
        try {
          await this.deps.saveTradeDB(t, true);
        } catch {}
        unknownRealSymbols.push(t.symbol);
        continue;
      }

      if (t.closeNeedsReconciliation === true || t.closeState === 'OPEN_UNKNOWN' || t.closeState === 'UNKNOWN') {
        unknownRealSymbols.push(t.symbol);
        continue;
      }

      const closeAttemptId = `cb_${t.id}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const prevCloseAttemptId = t.closeAttemptId;
      const prevCloseKind = t.closeKind;
      const prevCloseRequestedAt = t.closeRequestedAt;

      t.closeAttemptId = closeAttemptId;
      t.closeState = 'PENDING';
      t.closeKind = 'FULL';
      t.closeRequestedAt = Date.now();
      t.closeNeedsReconciliation = false;

      let intentSaved = false;
      try {
        await this.deps.saveTradeDB(t, true);
        intentSaved = true;
      } catch (saveErr: any) {
        t.status = 'OPEN';
        t.closeState = 'NOT_EXECUTED';
        t.closeNeedsReconciliation = false;
        t.closeReason = 'DURABLE_CLOSE_INTENT_SAVE_FAILED';
        t.closeError = sanitizeCloseError(saveErr) || 'DURABLE_CLOSE_INTENT_SAVE_FAILED';
        t.closeAttemptId = prevCloseAttemptId;
        t.closeKind = prevCloseKind;
        t.closeRequestedAt = prevCloseRequestedAt;
        notExecutedRealSymbols.push(t.symbol);
      }

      if (!intentSaved) continue;

      let res: any;
      let closeThrownErr: any = null;
      try {
        res = await this.deps.executeRealCloseOnExchange(t.symbol, t.side, {
          closeAttemptId,
          correlationId: t.correlationId
        });
      } catch (e: any) {
        closeThrownErr = e;
        console.log(`[CB] Error delegating close for ${t.symbol}:`, e?.message || e);
      }

      const closeOrderId = res ? normalizeOrderId(res.orderId) : undefined;
      const fullValidation = closeThrownErr
        ? { ok: false as const, reason: ORDER_OUTCOME_UNKNOWN }
        : validateConfirmedFullCloseResult(res);

      if (fullValidation.ok) {
        const confirmedOrderId = fullValidation.orderId;
        const actualClosePrice = fullValidation.closePrice;
        const filledNum = fullValidation.filledContracts;
        t.status = 'CLOSED';
        t.closeState = 'CONFIRMED_FULL_CLOSE';
        t.closeOrderId = confirmedOrderId;
        t.closePrice = actualClosePrice;
        t.closePriceSource = 'ACTUAL_FILL';
        t.closeTime = Date.now();
        t.closeConfirmedAt = t.closeTime;
        t.closeNeedsReconciliation = false;
        t.needsReconciliation = false;
        t.filledContracts = filledNum;
        t.remainingContracts = 0;
        const closeExecution = sanitizeActualExecutionEvidence(res.closeExecution);
        if (closeExecution?.orderId === confirmedOrderId) t.closeExecution = closeExecution;
        if (typeof res.requestedContracts === 'number' && Number.isFinite(res.requestedContracts)) {
          t.requestedContracts = res.requestedContracts;
        }
        if (res.warning) t.closeWarning = sanitizeCloseError(res.warning);

        const costModel = getCostModel(this.deps.getGlobalSettings());
        const takerCostModel = getShadowTakerCostModel(costModel);
        const { pnlUsd, grossPnlUsd, feeUsd, slippageUsd, leveragedPct } = getUnifiedTradeClosePnl(
          t.side,
          t.entryPrice,
          actualClosePrice!,
          t.amount || 0,
          t.leverage || 1,
          costModel
        );
        const takerRes = getUnifiedTradeClosePnl(
          t.side,
          t.entryPrice,
          actualClosePrice!,
          t.amount || 0,
          t.leverage || 1,
          takerCostModel
        );
        if (!t.history) t.history = [];
        const finalEventPnl = createActualOrEstimatedCloseEventPnl({
          side: t.side,
          entryPrice: t.entryPrice,
          closePrice: actualClosePrice,
          closedAmount: t.amount || 0,
          leverage: t.leverage || 1,
          closedContracts: filledNum,
          entryExecution: t.entryExecution,
          closeExecution: t.closeExecution,
          estimate: () => ({ pnlUsd, grossPnlUsd, feeUsd, slippageUsd })
        });
        t.history.push({
          time: t.closeTime,
          type: 'CLOSE',
          price: actualClosePrice!,
          amount: t.amount || 0,
          ...finalEventPnl
        });

        let totalPnlUsd = 0;
        let totalGrossPnlUsd = 0;
        let totalFeeUsd = 0;
        let totalSlippageUsd = 0;
        let totalTakerPnlUsd = 0;
        const initialTradeAmount = t.initialAmount || t.amount || 0;
        if (!t.initialAmount && initialTradeAmount > 0) t.initialAmount = initialTradeAmount;
        aggregateRealTradeClosePnl(t, h =>
          getUnifiedTradeClosePnl(t.side, t.entryPrice, h.price, h.amount, t.leverage || 1, costModel)
        );
        totalPnlUsd = t.pnl;
        totalGrossPnlUsd = t.grossPnlUsd;
        totalFeeUsd = t.feeUsd;
        totalSlippageUsd = t.slippageUsd;
        for (const h of t.history) {
          if (h && h.type === 'CLOSE') {
            const cTaker = getUnifiedTradeClosePnl(t.side, t.entryPrice, h.price, h.amount, t.leverage || 1, takerCostModel);
            totalTakerPnlUsd += cTaker.pnlUsd;
          }
        }

        t.pnl = totalPnlUsd;
        t.pnlPercent = initialTradeAmount > 0 ? (totalPnlUsd / initialTradeAmount) * 100 : Math.max(-100, leveragedPct);
        t.grossPnlUsd = totalGrossPnlUsd;
        t.feeUsd = totalFeeUsd;
        t.slippageUsd = totalSlippageUsd;
        t.costModelVersion = costModel.version || 2;
        t.netPnlTakerFeeUsd = Number(totalTakerPnlUsd.toFixed(6));
        t.netPnlTakerFee = initialTradeAmount > 0
          ? Number(((totalTakerPnlUsd / initialTradeAmount) * 100).toFixed(4))
          : Number(Math.max(-100, takerRes.pnlPercent).toFixed(4));
        t.outcome = t.pnlPercent > 0 ? 1 : 0;
        t.closeReason = `Forced close by Circuit Breaker: ${reason}`;
        t.notes = t.closeReason;

        try {
          await this.deps.saveTradeDB(t, true);
        } catch {}
        confirmedRealSymbols.push(t.symbol);
      } else if (!closeThrownErr && res && res.executionState === 'NOT_EXECUTED' && res.needsReconciliation === false) {
        t.status = 'OPEN';
        t.closeState = 'NOT_EXECUTED';
        t.closeNeedsReconciliation = false;
        t.closeReason = res.reason || 'CLOSE_NOT_EXECUTED';
        t.closeError = sanitizeCloseError(res.error);
        try {
          await this.deps.saveTradeDB(t, true);
        } catch {}
        notExecutedRealSymbols.push(t.symbol);
      } else {
        const isMalformed = !closeThrownErr && res?.success === true;
        const failReason = res?.reason || (isMalformed ? 'MALFORMED_CLOSE_CONFIRMATION' : ORDER_OUTCOME_UNKNOWN);
        const failErr = sanitizeCloseError(closeThrownErr || res?.error) || failReason;

        t.status = 'OPEN';
        t.closeState = 'OPEN_UNKNOWN';
        t.needsReconciliation = true;
        t.closeNeedsReconciliation = true;
        if (closeOrderId) t.closeOrderId = closeOrderId;
        t.closeReason = failReason;
        t.closeError = failErr;
        if (typeof res?.requestedContracts === 'number' && Number.isFinite(res.requestedContracts)) {
          t.requestedContracts = res.requestedContracts;
        }
        if (typeof res?.filledContracts === 'number' && Number.isFinite(res.filledContracts) && res.filledContracts > 0) {
          t.filledContracts = res.filledContracts;
        }
        if (typeof res?.remainingContracts === 'number' && Number.isFinite(res.remainingContracts)) {
          t.remainingContracts = res.remainingContracts;
        }
        if (res?.warning) t.closeWarning = sanitizeCloseError(res.warning);
        try {
          await this.deps.saveTradeDB(t, true);
        } catch {}
        unknownRealSymbols.push(t.symbol);
      }
    }

    // 3. Cancel sanctioned open orders read/cancel-only via getCcxtClient (NO new ccxt client construction, NO createOrder)
    try {
      const globalSettings = this.deps.getGlobalSettings();
      const config = globalSettings?.exchangeApiConfig;
      if (config && config.isEnabled && config.apiKey) {
        const client = this.deps.getCcxtClient(config);
        if (client) {
          try {
            if (!client.markets || Object.keys(client.markets).length === 0) {
              await client.loadMarkets?.().catch(() => {});
            }
            const openOrders = await client.fetchOpenOrders().catch(() => []);
            for (const order of openOrders) {
              const orderSymbol = order.symbol || '';
              const isSanctioned = virtualTrades.some(
                t =>
                  t.isReal &&
                  !t.isExternal &&
                  !t.isExchangeManual &&
                  t.mode !== 'EXTERNAL' &&
                  !t.id?.toString().includes('-external') &&
                  t.symbol.replace(/[\/:]/g, '').toUpperCase() === orderSymbol.replace(/[\/:]/g, '').toUpperCase()
              );
              if (!isSanctioned) {
                console.log(`[CB] Skipping order cancellation for manual external symbol: ${orderSymbol}`);
                continue;
              }
              await client.cancelOrder(order.id, order.symbol).catch((oErr: any) =>
                console.log(`[CB] Failed to cancel order ${order.id}: ${oErr?.message || oErr}`)
              );
            }
          } catch (oE: any) {
            console.log(`[CB] Cancel orders failure: ${oE?.message}`);
          }
        }
      }
    } catch (err: any) {
      console.error(`[CIRCUIT BREAKER] Error during exchange open order cancellation:`, err?.message || err);
    }

    if (confirmedRealSymbols.length > 0 || unknownRealSymbols.length > 0 || notExecutedRealSymbols.length > 0) {
      const lines: string[] = ['📋 <b>Circuit Breaker REAL Close Report</b>'];
      if (confirmedRealSymbols.length > 0) {
        lines.push(`Confirmed closed: ${confirmedRealSymbols.join(', ')}`);
      }
      if (unknownRealSymbols.length > 0) {
        lines.push(`⚠️ OPEN_UNKNOWN (manual reconciliation required): ${unknownRealSymbols.join(', ')}`);
      }
      if (notExecutedRealSymbols.length > 0) {
        lines.push(`Not executed: ${notExecutedRealSymbols.join(', ')}`);
      }
      this.deps.sendTelegramMessage(lines.join('\n'));
    }

    this.deps.saveBalanceDB();
  }

  public async manageTradesServerSide(): Promise<void> {
    try {
      const virtualTrades = this.deps.getVirtualTrades();
      if (Array.isArray(virtualTrades)) {
        if (!hasCheckedEstimatedRestartGap) {
          const openTrades = virtualTrades.filter(t => t && t.status === 'OPEN');
          if (openTrades.length > 0) {
            hasCheckedEstimatedRestartGap = true;
            let lastAlive = 0;
            for (const t of openTrades) {
              const val = Number(t.lastAliveAt || 0);
              if (val > lastAlive) lastAlive = val;
            }
            const now = Date.now();
            if (lastAlive > 0 && now - lastAlive > 45000) {
              const gaps = getRecordedGaps();
              const hasRecentRestartGap = gaps.some(
                g => (g.kind === 'RESTART_GAP' || g.kind === 'RESTART_GAP_ESTIMATED') &&
                     (g.to >= PROCESS_STARTED_AT - 5000 || g.from >= PROCESS_STARTED_AT - 5000)
              );
              if (!hasRecentRestartGap) {
                recordGap('RESTART_GAP_ESTIMATED', lastAlive, now, { source: 'trade_lastAliveAt' });
              }
            }
          }
        }

        applyPendingGapsToOpenTrades(virtualTrades, this.deps.saveTradeDB);
      }
    } catch (gapErr) {
      console.warn('[WATCHDOG] Failed to apply pending gaps to open trades:', gapErr);
    }

    const deps: VirtualTradeEngineDependencies = {
      getVirtualTrades: this.deps.getVirtualTrades,
      getGlobalSettings: this.deps.getGlobalSettings,
      getGlobalCcxtTickers: this.deps.getGlobalCcxtTickers,
      getWsTickers: this.deps.getWsTickers,
      getGlobalTrueOhlcv: this.deps.getGlobalTrueOhlcv,
      getGlobalMarketPulse: this.deps.getGlobalMarketPulse,
      getAiKnowledgeBase: this.deps.getAiKnowledgeBase,
      getVirtualBalance: () => this.getVirtualBalance(),
      setVirtualBalance: (val: number) => this.setVirtualBalance(val),
      getStartOfDayRealBalance: () => this.getStartOfDayRealBalance(),
      setStartOfDayRealBalance: (val: number) => this.setStartOfDayRealBalance(val),
      getStartOfWeekBalance: () => this.getStartOfWeekBalance(),
      setStartOfWeekBalance: (val: number) => this.setStartOfWeekBalance(val),
      isCircuitBreakerActive: () => this.getIsCircuitBreakerActive(),
      triggerCircuitBreaker: (reason: string) => this.triggerCircuitBreaker(reason),
      onRealBalanceSample: this.deps.onRealBalanceSample,
      canOpenRealEntry: this.deps.canOpenRealEntry,
      sizeAndApproveRealTrade: this.deps.sizeAndApproveRealTrade,
      getRealPositionsCache: this.deps.getRealPositionsCache,
      getCcxtClient: this.deps.getCcxtClient,
      fetchCachedRealBalance: (client: any, type: string, force: boolean, context: string) => this.fetchCachedRealBalance(client, type, force, context),
      getLastRealBalanceFetchInfo: () => this.getLastRealBalanceFetchInfo(),
      saveTradeDB: this.deps.saveTradeDB,
      saveBalanceDB: this.deps.saveBalanceDB,
      saveKnowledgeDB: this.deps.saveKnowledgeDB,
      sendTelegramMessage: this.deps.sendTelegramMessage,
      emitSignalsUpdated: this.deps.emitSignalsUpdated,
      executeRealCloseOnExchange: this.deps.executeRealCloseOnExchange,
      executeRealPartialCloseOnExchange: this.deps.executeRealPartialCloseOnExchange,
      executeRealOpenOnExchange: this.deps.executeRealOpenOnExchange,
      setRealTradeSlTpOnExchange: this.deps.setRealTradeSlTpOnExchange,
      runAiGeneration: this.deps.runAiGeneration,
      fetchGapCandles: this.deps.fetchGapCandles,
      getPublicExchange: this.deps.getPublicExchange,
      getApiHealth: this.deps.getApiHealth,
      commitPaperCloseTx: this.deps.commitPaperCloseTx,
      commitPaperDcaTx: this.deps.commitPaperDcaTx
    };

    await manageActiveTrades(deps);
  }
}
