import express from 'express';
import type { Request, Response, Router } from 'express';
import ccxt from 'ccxt';
import crypto from 'crypto';
import { normalizeExchangeId, DEFAULT_EXCHANGE } from '../services/activeExchange.ts';
import { isEntryPaused } from '../services/entryGate.ts';
import { evaluateEvidenceGate } from '../services/evidenceGate.ts';
import { resolveEvidenceTrades } from '../services/tradeArchive.ts';
import { getCostModel, getShadowTakerCostModel } from '../services/costModel.ts';
import { formatPriceStr } from '../utils/pricePrecision.ts';
import { normalizeOrderId, ORDER_OUTCOME_UNKNOWN, validateConfirmedFullCloseResult } from '../services/realTradeEngine.ts';
import { hasOpenOrUnresolvedRealExposure, normalizeSymbolKey } from '../services/realRiskGuard.ts';
import { getDefaultRealCloseAttemptGuard } from '../services/realCloseAttemptGuard.ts';
import {
  applyConfirmedReconciliation,
  getTradeReconciliationFingerprint,
  inspectTradeForReconciliation,
  type TradeReconciliationResult
} from '../services/tradeReconciliationService.ts';
import {
  aggregateRealTradeClosePnl,
  createActualOrEstimatedCloseEventPnl,
  sanitizeActualExecutionEvidence,
  sanitizeEntryExecutionForTrade
} from '../services/actualFillSettlement.ts';

export interface RealTradeRouterContext {
  getGlobalSettings: () => any;
  getVirtualTrades: () => any[];
  saveTradeDB: (trade: any, immediate?: boolean) => void | Promise<void>;
  sendTelegramMessage: (msg: string) => Promise<any>;
  sendTelegramTestMessage: (botToken: string, chatId: string) => Promise<{ success: boolean; error?: string }>;
  enrichExchangeError: (error: any) => string;
  getCcxtClient: (config: any) => any;
  getReadOnlyCcxtClient?: (config: any) => any;
  getUnifiedTradeClosePnl: (side: string, entryPrice: number, closePrice: number, amount: number, leverage: number, costModel?: any) => { pnlUsd: number; pnlPercent?: number; feeUsd?: number; slippageUsd?: number; grossPnlUsd?: number; costModelVersion?: number };
  findTickerInMap: (sym: string, map: any) => any;
  getWsTickers: () => Record<string, any>;
  getGlobalCcxtTickers: () => Record<string, any>;
  WEEX_HEADERS?: Record<string, string>;
  getTradeSyncAttempts: () => Map<string, number>;
  getRealPositionsCache: () => { data: any[]; lastUpdated: number };
  setRealPositionsCache: (cache: { data: any[]; lastUpdated: number }) => void;
  isRealTradingAllowed?: () => boolean;
  executeRealOpenOnExchange?: (symbol: string, side: string, amount: number, leverage: number, stopLoss?: number, takeProfit?: number, options?: { maxNotionalUsd?: number }) => Promise<any>;
  executeRealCloseOnExchange?: (symbol: string, side: string, options?: { closeAttemptId?: string; correlationId?: string; requestedContracts?: number }) => Promise<any>;
  executeWithRetry?: <T>(fn: () => Promise<T>, opName?: string, retries?: number, delay?: number) => Promise<T>;
  formatFuturesSymbol?: (symbol: string, exchange?: string) => string;
  getGlobalTrueOhlcv?: () => Record<string, any>;
  getApiHealth?: () => Record<string, any>;
  canOpenRealEntry?: (nowTs?: number) => { allowed: boolean; reason?: string };
  sizeAndApproveRealTrade?: (params: { marginUsd: number; leverage: number; slDistFrac: number; openRealTrades: any[]; minNotionalUsd?: number; nowTs?: number }) => { approved: boolean; reason?: string; cappedMarginUsd: number; cappedNotionalUsd: number; maxNotionalUsd: number };
}

export function createRealTradeRouter(ctx: RealTradeRouterContext): Router {
  const router = express.Router();

  const isAllowed = () => {
    if (ctx.isRealTradingAllowed) return ctx.isRealTradingAllowed();
    if (process.env.OFFLINE_MODE === '1' || process.env.TEST_MODE === '1') return false;
    return process.env.ENABLE_REAL_TRADING === 'true';
  };

  const reconciliationChecks = new Map<string, {
    tradeId: string;
    tradeFingerprint: string;
    result: TradeReconciliationResult;
    expiresAt: number;
  }>();
  const RECONCILIATION_CHECK_TTL_MS = 60_000;

  const findRealTrade = (tradeId: unknown) => {
    const id = String(tradeId || '').trim();
    if (!id) return undefined;
    return ctx.getVirtualTrades().find((trade: any) => trade?.isReal && String(trade.id) === id);
  };

  // Read-only evidence collection. No trade mutation, execution journal reservation or order submission.
  router.post('/real-trade/reconcile/check', async (req: Request, res: Response) => {
    const trade = findRealTrade(req.body?.tradeId);
    if (!trade) return res.status(404).json({ success: false, error: 'Реальная сделка не найдена' });
    try {
      const reconciliation = await inspectTradeForReconciliation(trade, {
        getGlobalSettings: ctx.getGlobalSettings,
        getReadOnlyCcxtClient: ctx.getReadOnlyCcxtClient,
        formatFuturesSymbol: ctx.formatFuturesSymbol,
        getFinalizedCloseResults: (closeAttemptId, symbol, side) =>
          getDefaultRealCloseAttemptGuard().getFinalizedResultsForAttempt(closeAttemptId, symbol, side)
      });
      const checkId = crypto.randomUUID();
      const expiresAt = Date.now() + RECONCILIATION_CHECK_TTL_MS;
      for (const [id, check] of reconciliationChecks) {
        if (check.expiresAt <= Date.now()) reconciliationChecks.delete(id);
      }
      reconciliationChecks.set(checkId, {
        tradeId: String(trade.id),
        tradeFingerprint: getTradeReconciliationFingerprint(trade),
        result: reconciliation,
        expiresAt
      });
      if (reconciliationChecks.size > 500) {
        const oldest = reconciliationChecks.keys().next().value;
        if (oldest) reconciliationChecks.delete(oldest);
      }
      return res.json({ success: true, checkId, expiresAt, reconciliation });
    } catch {
      return res.status(503).json({ success: false, error: 'Не удалось выполнить read-only сверку WEEX. Состояние сделки не изменено.' });
    }
  });

  // Confirmation trusts only a fresh server-side result tied to the unchanged trade state.
  router.post('/real-trade/reconcile/confirm', async (req: Request, res: Response) => {
    const trade = findRealTrade(req.body?.tradeId);
    const checkId = String(req.body?.checkId || '').trim();
    if (!trade) return res.status(404).json({ success: false, error: 'Реальная сделка не найдена' });
    const check = reconciliationChecks.get(checkId);
    if (!check || check.tradeId !== String(trade.id)) {
      return res.status(409).json({ success: false, error: 'Сначала выполните проверку состояния этой сделки', code: 'RECONCILIATION_CHECK_REQUIRED' });
    }
    if (check.expiresAt <= Date.now()) {
      reconciliationChecks.delete(checkId);
      return res.status(410).json({ success: false, error: 'Результат проверки устарел. Повторите сверку.', code: 'RECONCILIATION_CHECK_EXPIRED' });
    }
    if (!check.result.canConfirm) {
      return res.status(409).json({ success: false, error: 'Недостаточно однозначных доказательств для восстановления', code: 'RECONCILIATION_NOT_CONFIRMABLE' });
    }
    if (getTradeReconciliationFingerprint(trade) !== check.tradeFingerprint) {
      reconciliationChecks.delete(checkId);
      return res.status(409).json({ success: false, error: 'Сделка изменилась после проверки. Повторите сверку.', code: 'RECONCILIATION_TRADE_CHANGED' });
    }

    let fresh: TradeReconciliationResult;
    try {
      fresh = await inspectTradeForReconciliation(trade, {
        getGlobalSettings: ctx.getGlobalSettings,
        getReadOnlyCcxtClient: ctx.getReadOnlyCcxtClient,
        formatFuturesSymbol: ctx.formatFuturesSymbol,
        getFinalizedCloseResults: (closeAttemptId, symbol, side) =>
          getDefaultRealCloseAttemptGuard().getFinalizedResultsForAttempt(closeAttemptId, symbol, side)
      });
    } catch {
      return res.status(503).json({ success: false, error: 'Повторная сверка недоступна. Состояние сделки не изменено.' });
    }
    if (!fresh.canConfirm || fresh.status !== check.result.status || fresh.evidenceFingerprint !== check.result.evidenceFingerprint) {
      reconciliationChecks.delete(checkId);
      return res.status(409).json({
        success: false,
        error: 'Свежие доказательства отличаются от результата проверки. Состояние не изменено.',
        code: 'RECONCILIATION_RECHECK_REQUIRED',
        reconciliation: fresh
      });
    }

    try {
      const updated = applyConfirmedReconciliation(trade, fresh, {
        now: Date.now(),
        costModel: getCostModel(ctx.getGlobalSettings()),
        getUnifiedTradeClosePnl: ctx.getUnifiedTradeClosePnl
      });
      // Persist an independent recovered object first; unresolved in-memory state stays untouched on failure.
      await ctx.saveTradeDB(updated, true);
      for (const key of Object.keys(trade)) delete trade[key];
      Object.assign(trade, updated);
      reconciliationChecks.delete(checkId);
      return res.json({ success: true, trade, reconciliation: fresh });
    } catch {
      reconciliationChecks.delete(checkId);
      return res.status(409).json({
        success: false,
        error: 'Восстановление не сохранено. Состояние сделки оставлено без изменений; повторите проверку.',
        code: 'RECONCILIATION_APPLY_FAILED'
      });
    }
  });

  // POST /api/real-trade/open
  router.post('/real-trade/open', async (req: Request, res: Response) => {
    if (!isAllowed()) {
      return res.status(403).json({
        success: false,
        error: 'Real trading is disabled by ENABLE_REAL_TRADING guard (set ENABLE_REAL_TRADING=true in environment)'
      });
    }
    const { symbol, side, amount, leverage, stopLoss, takeProfit } = req.body;
    if (!symbol || !amount) {
      return res.status(400).json({ success: false, error: 'Symbol and amount are required' });
    }
    const reqSide = typeof side === 'string' ? side.trim().toUpperCase() : '';
    if (reqSide !== 'LONG' && reqSide !== 'SHORT') {
      return res.status(400).json({ success: false, error: 'Side must be LONG or SHORT' });
    }

    // T7.5: Stale market data check before real order entry
    const pauseStatus = isEntryPaused(undefined, {
      getGlobalTrueOhlcv: ctx.getGlobalTrueOhlcv,
      getGlobalSettings: () => ctx.getGlobalSettings(),
      getGlobalCcxtTickers: ctx.getGlobalCcxtTickers,
      getApiHealth: ctx.getApiHealth
    });
    if (pauseStatus.paused && pauseStatus.reason?.startsWith('stale_data')) {
      return res.status(503).json({
        success: false,
        error: `Real trading paused due to stale market data: ${pauseStatus.reason}`
      });
    }

    // N1: RealRiskGuard gate on real trade open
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

    // Жесткое ограничение для реальной торговли: не более 6 открытых сделок и не более 3 в одном направлении
    const allTrades = ctx.getVirtualTrades();
    const openRealTrades = allTrades.filter(hasOpenOrUnresolvedRealExposure);
    const globalSettings = ctx.getGlobalSettings();
    const requestedSymbolKey = normalizeSymbolKey(symbol);
    const existingRealExposure = openRealTrades.find(t => normalizeSymbolKey(t?.symbol) === requestedSymbolKey);
    if (existingRealExposure) {
      return res.status(409).json({
        success: false,
        reason: 'UNRESOLVED_REAL_EXPOSURE',
        error: `Для ${symbol} уже существует открытая или требующая сверки реальная сделка (${existingRealExposure.id}). Повторный ордер заблокирован.`,
        tradeId: existingRealExposure.id,
        status: existingRealExposure.status,
        needsReconciliation: existingRealExposure.status !== 'OPEN'
      });
    }

    // T7.1: Evidence Gate for real trading orders
    const evidenceGate = evaluateEvidenceGate(resolveEvidenceTrades(allTrades, globalSettings), globalSettings);
    if (!evidenceGate.passed) {
      console.log(`[REAL TRADE ROUTE] Blocked manual real open for ${symbol}: ${evidenceGate.reason}`);
      return res.status(403).json({
        success: false,
        error: evidenceGate.reason,
        evidenceGate
      });
    }
    if (evidenceGate.overrideActive) {
      console.warn(`[EVIDENCE GATE OVERRIDE] Proceeding with manual real open for ${symbol}: ${evidenceGate.reason}`);
    }

    const maxRealAllowed = Math.min(6, globalSettings?.maxActivePositionsReal ?? 6);
    if (openRealTrades.length >= maxRealAllowed) {
      return res.status(400).json({
        success: false,
        error: `Достигнут максимальный лимит открытых реальных сделок (${openRealTrades.length}/${maxRealAllowed}). Разрешено не более 6.`
      });
    }

    const sameDirRealCount = openRealTrades.filter(t => t.side === reqSide).length;
    const maxSameReal = Math.min(3, globalSettings?.maxSameDirectionPositions ?? 3);
    if (sameDirRealCount >= maxSameReal) {
      return res.status(400).json({
        success: false,
        error: `Достигнут лимит реальных позиций в направлении ${reqSide} (${sameDirRealCount}/${maxSameReal}). Не более 3 в одном направлении.`
      });
    }
    let realMaxNotionalUsd: number | undefined;
    if (globalSettings?.realRiskGuardEnabled !== false && ctx.sizeAndApproveRealTrade) {
      const lev = Math.max(1, Number(leverage || 1));
      const marginNum = Number(amount);
      const reqEntryPrice = Number(req.body?.entryPrice || 0);
      let refPrice = Number.isFinite(reqEntryPrice) && reqEntryPrice > 0 ? reqEntryPrice : 0;
      if (refPrice <= 0) {
        const wsMap = ctx.getWsTickers ? ctx.getWsTickers() : {};
        const ccxtMap = ctx.getGlobalCcxtTickers ? ctx.getGlobalCcxtTickers() : {};
        const tick = ctx.findTickerInMap?.(symbol, wsMap?.weex || wsMap?.Weex || ccxtMap?.weex || ccxtMap?.Weex || {});
        if (tick && Number(tick.last || tick.close || 0) > 0) {
          refPrice = Number(tick.last || tick.close);
        }
      }
      const slNum = Number(stopLoss || 0);
      const slDistFrac = (refPrice > 0 && slNum > 0) ? Math.abs(slNum - refPrice) / refPrice : 0.03;
      const sizing = ctx.sizeAndApproveRealTrade({
        marginUsd: marginNum,
        leverage: lev,
        slDistFrac,
        openRealTrades
      });
      if (!sizing.approved || marginNum > sizing.cappedMarginUsd + 0.01) {
        return res.status(403).json({
          success: false,
          reason: !sizing.approved ? sizing.reason : 'real_guard_manual_size_exceeds_limit',
          error: !sizing.approved
            ? `Real entry blocked by RealRiskGuard: ${sizing.reason || 'risk_limit'}`
            : `Manual order margin $${marginNum.toFixed(2)} exceeds RealRiskGuard limit $${sizing.cappedMarginUsd.toFixed(2)} (max notional $${sizing.maxNotionalUsd.toFixed(2)})`,
          maxMarginUsd: sizing.cappedMarginUsd,
          maxNotionalUsd: sizing.maxNotionalUsd
        });
      }
      realMaxNotionalUsd = sizing.maxNotionalUsd;
    }

    if (ctx.executeRealOpenOnExchange) {
      const result = await ctx.executeRealOpenOnExchange(
        symbol,
        reqSide,
        amount,
        leverage || 1,
        stopLoss,
        takeProfit,
        realMaxNotionalUsd !== undefined ? { maxNotionalUsd: realMaxNotionalUsd } : undefined
      );
      if (!result.success) {
        return res.status(400).json(result);
      }
      return res.json(result);
    }
    res.status(500).json({ success: false, error: 'executeRealOpenOnExchange not configured in context' });
  });

  // POST /api/real-trade/close
  router.post('/real-trade/close', async (req: Request, res: Response) => {
    if (!isAllowed()) {
      return res.status(403).json({
        success: false,
        error: 'Real trading is disabled by ENABLE_REAL_TRADING guard (set ENABLE_REAL_TRADING=true in environment)'
      });
    }
    const { symbol, side, amount, closeAttemptId, correlationId, tradeId } = req.body || {};
    if (!symbol || typeof symbol !== 'string' || !symbol.trim()) {
      return res.status(400).json({ success: false, error: 'Symbol is required' });
    }
    const reqSide = typeof side === 'string' ? side.trim().toUpperCase() : '';
    if (reqSide !== 'LONG' && reqSide !== 'SHORT') {
      return res.status(400).json({ success: false, error: 'Side must be LONG or SHORT' });
    }
    const config = ctx.getGlobalSettings()?.exchangeApiConfig;
    if (!config || !config.isEnabled) {
      return res.status(400).json({ success: false, error: 'Exchange API is not configured or disabled' });
    }
    if (!ctx.executeRealCloseOnExchange) {
      return res.status(500).json({
        success: false,
        executionState: 'UNKNOWN',
        needsReconciliation: true,
        error: 'executeRealCloseOnExchange not configured in context'
      });
    }

    const reqContractsNum = amount !== undefined && amount !== null ? Number(amount) : undefined;
    const requestedContracts = (typeof reqContractsNum === 'number' && Number.isFinite(reqContractsNum) && reqContractsNum > 0)
      ? reqContractsNum
      : undefined;
    const attemptId = (typeof closeAttemptId === 'string' && closeAttemptId.trim())
      ? closeAttemptId.trim()
      : `route_close_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const linkedTrade = tradeId !== undefined ? findRealTrade(tradeId) : undefined;
    if (tradeId !== undefined && !linkedTrade) {
      return res.status(404).json({ success: false, error: 'Реальная сделка для закрытия не найдена' });
    }
    if (linkedTrade && (
      normalizeSymbolKey(linkedTrade.symbol) !== normalizeSymbolKey(symbol) ||
      String(linkedTrade.side).toUpperCase() !== reqSide ||
      linkedTrade.status !== 'OPEN'
    )) {
      return res.status(409).json({ success: false, error: 'Сделка изменилась или не соответствует symbol/side', closeAttemptId: attemptId });
    }
    if (linkedTrade && linkedTrade.closeState === 'CONFIRMED_FULL_CLOSE' && linkedTrade.closeOrderId &&
      typeof linkedTrade.closePrice === 'number' && linkedTrade.closePrice > 0 &&
      typeof linkedTrade.filledContracts === 'number' && linkedTrade.filledContracts > 0 &&
      linkedTrade.remainingContracts === 0) {
      const replayCloseExecution = sanitizeActualExecutionEvidence(linkedTrade.closeExecution);
      return res.status(200).json({
        success: true,
        executionState: 'CONFIRMED_FULL_CLOSE',
        orderId: linkedTrade.closeOrderId,
        closePrice: linkedTrade.closePrice,
        filledContracts: linkedTrade.filledContracts,
        remainingContracts: 0,
        needsReconciliation: false,
        closeAttemptId: linkedTrade.closeAttemptId || attemptId,
        ...(replayCloseExecution?.orderId === linkedTrade.closeOrderId ? { closeExecution: replayCloseExecution } : {}),
        replayed: true
      });
    }
    if (linkedTrade && (linkedTrade.closeState === 'PENDING' || linkedTrade.closeState === 'OPEN_UNKNOWN' || linkedTrade.closeNeedsReconciliation)) {
      return res.status(409).json({
        success: false,
        executionState: 'UNKNOWN',
        needsReconciliation: true,
        reason: 'CLOSE_RECONCILIATION_REQUIRED',
        error: 'Повторный ордер запрещён до завершения сверки предыдущей попытки',
        closeAttemptId: linkedTrade.closeAttemptId || attemptId
      });
    }
    const linkedOriginal = linkedTrade ? JSON.parse(JSON.stringify(linkedTrade)) : undefined;
    if (linkedTrade) {
      sanitizeEntryExecutionForTrade(linkedTrade);
      linkedTrade.closeAttemptId = attemptId;
      linkedTrade.closeKind = 'FULL';
      linkedTrade.closeState = 'PENDING';
      linkedTrade.closeRequestedAt = Date.now();
      linkedTrade.closeNeedsReconciliation = true;
      linkedTrade.needsReconciliation = true;
      linkedTrade.closeReasonCode = linkedTrade.closeReasonCode || 'MANUAL';
      linkedTrade.closedBy = 'USER';
      if (requestedContracts !== undefined) linkedTrade.requestedContracts = requestedContracts;
      if (typeof correlationId === 'string' && correlationId.trim()) linkedTrade.correlationId = correlationId.trim();
      try {
        await ctx.saveTradeDB(linkedTrade, true);
      } catch {
        for (const key of Object.keys(linkedTrade)) delete linkedTrade[key];
        Object.assign(linkedTrade, linkedOriginal);
        try { await ctx.saveTradeDB(linkedTrade, true); } catch { /* no order was submitted */ }
        return res.status(503).json({
          success: false,
          executionState: 'UNKNOWN',
          needsReconciliation: false,
          error: 'Не удалось сохранить намерение закрытия. Ордер не отправлялся.',
          closeAttemptId: attemptId
        });
      }
    }

    try {
      const result = await ctx.executeRealCloseOnExchange(
        symbol.trim(),
        reqSide,
        {
          closeAttemptId: attemptId,
          ...(typeof correlationId === 'string' && correlationId.trim() ? { correlationId: correlationId.trim() } : {}),
          ...(requestedContracts !== undefined ? { requestedContracts } : {})
        }
      );

      const fullValidation = validateConfirmedFullCloseResult(result);
      const closeExecution = fullValidation.ok ? sanitizeActualExecutionEvidence(result.closeExecution) : undefined;
      const confirmedCloseExecution = fullValidation.ok && closeExecution?.orderId === fullValidation.orderId
        ? closeExecution
        : undefined;

      if (fullValidation.ok) {
        if (linkedTrade) {
          linkedTrade.closeState = 'CONFIRMED_FULL_CLOSE';
          linkedTrade.closeOrderId = fullValidation.orderId;
          linkedTrade.closePrice = fullValidation.closePrice;
          linkedTrade.closePriceSource = 'ACTUAL_FILL';
          linkedTrade.filledContracts = fullValidation.filledContracts;
          linkedTrade.remainingContracts = 0;
          linkedTrade.closeConfirmedAt = Date.now();
          linkedTrade.closeNeedsReconciliation = false;
          linkedTrade.needsReconciliation = false;
          if (confirmedCloseExecution) linkedTrade.closeExecution = confirmedCloseExecution;
          else delete linkedTrade.closeExecution;
          await ctx.saveTradeDB(linkedTrade, true);
        }
        return res.status(200).json({
          ...result,
          closeExecution: confirmedCloseExecution,
          success: true,
          executionState: 'CONFIRMED_FULL_CLOSE',
          orderId: fullValidation.orderId,
          closePrice: fullValidation.closePrice,
          filledContracts: fullValidation.filledContracts,
          remainingContracts: 0,
          needsReconciliation: false,
          closeAttemptId: result.closeAttemptId || attemptId
        });
      }

      if (result && result.executionState === 'NOT_EXECUTED' && result.needsReconciliation === false) {
        if (linkedTrade) {
          linkedTrade.closeState = 'NOT_EXECUTED';
          linkedTrade.closeNeedsReconciliation = false;
          linkedTrade.needsReconciliation = false;
          linkedTrade.closeReason = result.reason || 'NOT_EXECUTED';
          await ctx.saveTradeDB(linkedTrade, true);
        }
        return res.status(400).json({
          ...result,
          success: false,
          executionState: 'NOT_EXECUTED',
          needsReconciliation: false,
          closeAttemptId: result.closeAttemptId || attemptId
        });
      }

      const isMalformedSuccess = Boolean(result && result.success === true);
      if (linkedTrade) {
        linkedTrade.status = 'OPEN';
        linkedTrade.closeState = 'OPEN_UNKNOWN';
        linkedTrade.closeNeedsReconciliation = true;
        linkedTrade.needsReconciliation = true;
        linkedTrade.closeOrderId = normalizeOrderId(result?.orderId);
        linkedTrade.closeReason = result?.reason || (isMalformedSuccess ? 'MALFORMED_CLOSE_CONFIRMATION' : ORDER_OUTCOME_UNKNOWN);
        linkedTrade.closeError = String(result?.error || 'Unconfirmed close outcome').slice(0, 500);
        await ctx.saveTradeDB(linkedTrade, true);
      }
      return res.status(409).json({
        ...(result && typeof result === 'object' ? result : {}),
        success: false,
        executionState: 'UNKNOWN',
        needsReconciliation: true,
        reason: result?.reason || (isMalformedSuccess ? 'MALFORMED_CLOSE_CONFIRMATION' : ORDER_OUTCOME_UNKNOWN),
        error: result?.error || 'Unconfirmed or ambiguous close outcome on exchange; manual reconciliation required',
        closeAttemptId: result?.closeAttemptId || attemptId
      });
    } catch (err: any) {
      if (linkedTrade) {
        linkedTrade.status = 'OPEN';
        linkedTrade.closeState = 'OPEN_UNKNOWN';
        linkedTrade.closeNeedsReconciliation = true;
        linkedTrade.needsReconciliation = true;
        linkedTrade.closeReason = linkedTrade.closeReason || ORDER_OUTCOME_UNKNOWN;
        linkedTrade.closeError = String(err?.message || 'Close outcome or confirmation persistence failed').slice(0, 500);
        try { await ctx.saveTradeDB(linkedTrade, true); } catch { /* response remains fail-closed */ }
      }
      return res.status(409).json({
        success: false,
        executionState: 'UNKNOWN',
        needsReconciliation: true,
        reason: ORDER_OUTCOME_UNKNOWN,
        error: ctx.enrichExchangeError ? ctx.enrichExchangeError(err) : (err?.message || 'Error closing position on exchange'),
        closeAttemptId: attemptId
      });
    }
  });

  // Canonical /settings/telegram/test and /settings/exchange/test live in settingsRoutes.ts (with CONFIGURED_SECRET_MASK support).

  // GET /api/exchange/balance
  router.get('/exchange/balance', async (req: Request, res: Response) => {
    try {
      const globalSettings = ctx.getGlobalSettings();
      const config = globalSettings.exchangeApiConfig;
      if (!config || !config.isEnabled || !config.apiKey) {
        return res.status(400).json({ success: false, error: 'API биржи не настроено' });
      }
      const exchange = normalizeExchangeId(config.exchange);
      const exClass = (exchange === 'weex' ? ccxt.weex : undefined) as typeof ccxt.Exchange | undefined;
      if (!exClass) return res.status(400).json({ success: false, error: 'Invalid exchange' });
      
      const typesToCheck = ['swap', 'future', 'spot'] as const;

      let maxUsdt = 0;
      let balanceTypeUsed = 'unknown';

      for (const type of typesToCheck) {
        try {
          const client = new exClass({
            apiKey: config.apiKey,
            secret: config.apiSecret,
            password: config.password,
            enableRateLimit: true,
            options: { defaultType: type },
            headers: ctx.WEEX_HEADERS
          });
          const balance = await client.fetchBalance();
          const anyBalance = balance as any;
          const usdt = anyBalance.USDT?.total || anyBalance.total?.USDT || 0;
          const numUsdt = parseFloat(String(usdt));
          if (!isNaN(numUsdt) && numUsdt > maxUsdt) {
            maxUsdt = numUsdt;
            balanceTypeUsed = type;
          }
        } catch (err) {
          // Suppress individual account type errors
        }
      }

      if (maxUsdt === 0) {
        try {
          const defaultOptions = { defaultType: 'swap' } as const;
          const client = new exClass({
            apiKey: config.apiKey,
            secret: config.apiSecret,
            password: config.password,
            enableRateLimit: true,
            options: defaultOptions,
            headers: ctx.WEEX_HEADERS
          });
          const balance = await client.fetchBalance({ type: defaultOptions.defaultType });
          const anyBalance = balance as any;
          const usdt = anyBalance.USDT?.total || anyBalance.total?.USDT || 0;
          const numUsdt = parseFloat(String(usdt));
          if (!isNaN(numUsdt) && numUsdt > 0) {
            maxUsdt = numUsdt;
            balanceTypeUsed = defaultOptions.defaultType;
          }
        } catch (fallbackErr) {
          // Soft logging
        }
      }

      res.json({ success: true, balance: maxUsdt, type: balanceTypeUsed });
    } catch (e: any) {
      res.status(500).json({ success: false, error: ctx.enrichExchangeError(e) });
    }
  });

  // GET /api/real-trade/positions
  router.get('/real-trade/positions', async (req: Request, res: Response) => {
    try {
      const globalSettings = ctx.getGlobalSettings();
      const config = globalSettings.exchangeApiConfig;
      if (!config || !config.isEnabled || !config.apiKey) {
        return res.status(400).json({ success: false, error: 'API биржи не настроено' });
      }

      const realPositionsCache = ctx.getRealPositionsCache();
      // Server-side cache to protect client from exceeding aggressive exchange rate limits (e.g. 429 errors from Weex)
      if (Date.now() - realPositionsCache.lastUpdated < 3000 && realPositionsCache.data.length > 0) {
        return res.json({ success: true, data: realPositionsCache.data, cached: true });
      }

      // Private reads never fall back to the execution-gated client.
      const client = ctx.getReadOnlyCcxtClient?.(config);
      if (!client) return res.status(400).json({ success: false, error: 'Не удалось инициализировать CCXT клиент' });
      
      // Fetch active positions
      const positions = await client.fetchPositions();
      const activePositions = positions.filter((p: any) => p.contracts && p.contracts > 0);
      
      // Fetch open trigger orders to locate active StopLoss/TakeProfit orders
      let openOrders: any[] = [];
      try {
        if (activePositions.length > 0 && client.has['fetchOpenOrders']) {
          openOrders = await client.fetchOpenOrders().catch(() => []);
        }
      } catch (orderErr) {
        console.log('[REAL SYNC] Failed to fetch open orders for SL/TP syncing:', orderErr);
      }

      const normalize = (sym: string) => sym.replace(/[\/:]/g, '').toUpperCase();
      const virtualTrades = ctx.getVirtualTrades();
      
      activePositions.forEach((pos: any) => {
        // Find matching database trade (virtualTrades)
        let dbTrade = virtualTrades.find(t => t.status === 'OPEN' && t.isReal && normalize(t.symbol) === normalize(pos.symbol));
        
        const slPriceEx = parseFloat(pos.stopLoss || pos.info?.stopLoss || pos.info?.stopLossPrice || pos.info?.sl || pos.info?.slPrice || pos.info?.stopLossPricePoint || 0);
        const tpPriceEx = parseFloat(pos.takeProfit || pos.info?.takeProfit || pos.info?.takeProfitPrice || pos.info?.tp || pos.info?.tpPrice || pos.info?.takeProfitPricePoint || 0);
        
        const entryPrice = parseFloat(pos.entryPrice || pos.price || 0);
        const side = (pos.side === 'long' || pos.side === 'LONG' || pos.side === 'buy' || pos.side === 'BUY') ? 'LONG' : 'SHORT';
        
        let stopLossVal = slPriceEx > 0 ? slPriceEx : undefined;
        let takeProfitVal = tpPriceEx > 0 ? tpPriceEx : undefined;

        // Search open trigger orders for this position
        const symbolOrders = openOrders.filter((o: any) => normalize(o.symbol) === normalize(pos.symbol));
        symbolOrders.forEach((order: any) => {
          const triggerPrice = parseFloat(order.stopPrice || order.triggerPrice || order.price || order.info?.triggerPrice || order.info?.stopPrice || order.info?.stopPricePoint || order.info?.triggerPricePoint || 0);
          if (triggerPrice > 0 && entryPrice > 0) {
            if (side === 'SHORT') {
              if (triggerPrice > entryPrice) {
                stopLossVal = triggerPrice;
              } else if (triggerPrice < entryPrice) {
                takeProfitVal = triggerPrice;
              }
            } else if (side === 'LONG') {
              if (triggerPrice < entryPrice) {
                stopLossVal = triggerPrice;
              } else if (triggerPrice > entryPrice) {
                takeProfitVal = triggerPrice;
              }
            }
          }
        });

        if (!dbTrade) {
          // Check if a real trade for this symbol was CLOSED very recently (e.g., within 45 seconds) in virtualTrades.
          const recentlyClosedReal = virtualTrades.find(t => 
            t.status === 'CLOSED' && 
            t.isReal && 
            normalize(t.symbol) === normalize(pos.symbol) && 
            (Date.now() - (t.closeTime || 0) < 45000)
          );
          if (recentlyClosedReal) {
            console.log(`[REAL SYNC] Skipping duplicate shadow trade creation for ${pos.symbol} (closed ${(Date.now() - (recentlyClosedReal.closeTime || 0)) / 1000}s ago).`);
            return;
          }

          // Auto-create a shadow db trade in virtualTrades
          const leverageVal = parseFloat(pos.leverage) || 10;
          const amountVal = parseFloat(pos.initialMargin || pos.margin || 0) || ((parseFloat(pos.contracts || pos.amount || 0) * entryPrice) / leverageVal) || 10;
          
          const newTradeId = 'real-' + normalize(pos.symbol) + '-' + Date.now() + '-external';
          dbTrade = {
            id: newTradeId,
            symbol: pos.symbol,
            exchange: config.exchange ? normalizeExchangeId(config.exchange) : DEFAULT_EXCHANGE,
            entryPrice: entryPrice,
            amount: amountVal,
            leverage: leverageVal,
            side: side,
            status: 'OPEN',
            openTime: pos.timestamp || Date.now(),
            mode: 'EXTERNAL',
            isReal: true,
            isExternal: true,
            isExchangeManual: true,
            signalAiScore: 0,
            stopLoss: stopLossVal,
            takeProfit: takeProfitVal,
            highestPrice: entryPrice,
            lowestPrice: entryPrice,
            history: [{ time: Date.now(), type: 'OPEN', price: entryPrice, amount: amountVal }]
          };
          
          dbTrade.initialAmount = amountVal;
          virtualTrades.push(dbTrade);
          console.log(`[REAL SYNC] Automatically created shadow record for external position ${pos.symbol} (${side}) with status OPEN`);
          ctx.saveTradeDB(dbTrade);
        } else {
          let updated = false;
          
          if (stopLossVal && dbTrade.stopLoss !== stopLossVal) {
            dbTrade.stopLoss = stopLossVal;
            updated = true;
          }
          if (takeProfitVal && dbTrade.takeProfit !== takeProfitVal) {
            dbTrade.takeProfit = takeProfitVal;
            updated = true;
          }
          
          if (updated) {
            ctx.saveTradeDB(dbTrade);
          }
        }
        
        // Inject synced database properties back into ccxt position object so the client UI receives them instantly!
        pos.id = dbTrade.id;
        pos.mode = dbTrade.mode;
        pos.stopLoss = dbTrade.stopLoss;
        pos.takeProfit = dbTrade.takeProfit;
        pos.isExternal = dbTrade.isExternal || dbTrade.isExchangeManual || dbTrade.mode === 'EXTERNAL' || false;
        pos.isExchangeManual = dbTrade.isExchangeManual || dbTrade.mode === 'EXTERNAL' || false;

        let posPercentage = parseFloat(pos.percentage);
        if (isNaN(posPercentage) || posPercentage === 0) {
          const unrealizedPnlVal = parseFloat(pos.unrealizedPnl || 0);
          const marginVal = parseFloat(pos.initialMargin || pos.margin || 0);
          if (marginVal > 0) {
            pos.percentage = (unrealizedPnlVal / marginVal) * 100;
          } else {
            pos.percentage = 0;
          }
        }
      });

      // Auto-sync database trades that might have been closed externally on the exchange
      const activeExchangeSymbols = new Set(activePositions.map((pos: any) => normalize(pos.symbol)));
      
      const dbOpenedRealTrades = virtualTrades.filter(t => 
        t.isReal && (
          (t.status === 'OPEN' && (Date.now() - t.openTime > 20000)) ||
          (t.status === 'CLOSED' && (t.pnlPercent === 0 || t.closePrice === t.entryPrice) && (Date.now() - (t.closeTime || t.openTime || 0) < 48 * 3600 * 1000))
        )
      );
      
      const tradeSyncAttempts = ctx.getTradeSyncAttempts();

      for (const dbTrade of dbOpenedRealTrades) {
        const hasUnresolvedLifecycle = dbTrade.status === 'PENDING_OPEN' || dbTrade.status === 'OPEN_UNKNOWN' ||
          dbTrade.closeState === 'PENDING' || dbTrade.closeState === 'OPEN_UNKNOWN' ||
          dbTrade.closeNeedsReconciliation === true || dbTrade.needsReconciliation === true;
        // Unknown entry/close states are reconciled only through the explicit evidence-based flow above.
        if (hasUnresolvedLifecycle) continue;
        // Never infer an external close from a latest opposite-side fill/order. This path only
        // finishes local persistence for a full close already confirmed by the execution server.
        const hasPersistedConfirmedFullClose = dbTrade.status === 'OPEN' &&
          dbTrade.closeState === 'CONFIRMED_FULL_CLOSE' &&
          Boolean(normalizeOrderId(dbTrade.closeOrderId)) &&
          typeof dbTrade.closePrice === 'number' && Number.isFinite(dbTrade.closePrice) && dbTrade.closePrice > 0 &&
          dbTrade.closePriceSource === 'ACTUAL_FILL' &&
          typeof dbTrade.filledContracts === 'number' && Number.isFinite(dbTrade.filledContracts) && dbTrade.filledContracts > 0 &&
          dbTrade.remainingContracts === 0;
        if (!hasPersistedConfirmedFullClose) continue;
        const dbNorm = normalize(dbTrade.symbol);
        const isAlreadyClosedInDb = dbTrade.status === 'CLOSED';
        
        if (!activeExchangeSymbols.has(dbNorm) || isAlreadyClosedInDb) {
          const lastAttempt = tradeSyncAttempts.get(dbTrade.id) || 0;
          if (Date.now() - lastAttempt < 60000) {
            continue;
          }
          tradeSyncAttempts.set(dbTrade.id, Date.now());

          if (!isAlreadyClosedInDb) {
            console.log(`[REAL SYNC] Trade ${dbTrade.id} (${dbTrade.symbol}) is no longer active on the exchange. Closing it locally with real prices.`);
          } else {
            console.log(`[REAL SYNC] Healing previously zeroed closed trade ${dbTrade.id} (${dbTrade.symbol}).`);
          }
          
          const clPrice = dbTrade.closePrice;
          const confirmedCloseOrderId = normalizeOrderId(dbTrade.closeOrderId)!;
          const confirmedCloseExecution = sanitizeActualExecutionEvidence(dbTrade.closeExecution);
          const closeExecution = confirmedCloseExecution?.orderId === confirmedCloseOrderId
            ? confirmedCloseExecution
            : undefined;
          // Price/contracts/order lineage came from the strict confirmed execution result,
          // not from an unrelated latest trade, closed order, ticker or websocket cache.
          const mayApplySync = !isAlreadyClosedInDb;
          if (mayApplySync) {
            const wasOpen = dbTrade.status === 'OPEN';
            dbTrade.status = 'CLOSED';
            if (wasOpen) {
              dbTrade.closeTime = Date.now();
            }
            dbTrade.closePrice = clPrice;
            
            if (!dbTrade.history) dbTrade.history = [];

            const costModel = getCostModel(ctx.getGlobalSettings ? ctx.getGlobalSettings() : undefined);
            const takerCostModel = getShadowTakerCostModel(costModel);
            const initialTradeAmount = dbTrade.initialAmount || dbTrade.amount;
            if (!dbTrade.initialAmount) {
              dbTrade.initialAmount = initialTradeAmount;
            }
            const estimateClose = (event: any) => ctx.getUnifiedTradeClosePnl(
              dbTrade.side,
              dbTrade.entryPrice,
              event.price,
              event.amount,
              dbTrade.leverage,
              costModel
            );
            if (wasOpen) {
              const entryExecution = sanitizeEntryExecutionForTrade(dbTrade);
              const closeEvent = {
                time: Date.now(),
                type: 'CLOSE',
                price: clPrice,
                amount: dbTrade.amount
              };
              dbTrade.history.push({
                ...closeEvent,
                ...createActualOrEstimatedCloseEventPnl({
                  side: dbTrade.side,
                  entryPrice: dbTrade.entryPrice,
                  closePrice: clPrice,
                  closedAmount: dbTrade.amount,
                  leverage: dbTrade.leverage,
                  closedContracts: dbTrade.filledContracts,
                  entryExecution: dbTrade.entryExecution,
                  closeExecution,
                  estimate: () => estimateClose(closeEvent)
                })
              });
            }

            aggregateRealTradeClosePnl(dbTrade, estimateClose);
            let totalTakerPnlUsd = 0;
            dbTrade.history.forEach((h: any) => {
              if (h.type === 'CLOSE') {
                const takerRes = ctx.getUnifiedTradeClosePnl(dbTrade.side, dbTrade.entryPrice, h.price, h.amount, dbTrade.leverage, takerCostModel);
                totalTakerPnlUsd += takerRes.pnlUsd;
              }
            });

            const totalPnlPercent = Number(dbTrade.pnlPercent || 0);
            const totalTakerPnlPercent = initialTradeAmount > 0 ? (totalTakerPnlUsd / initialTradeAmount) * 100 : 0;
            dbTrade.costModelVersion = costModel.version || 2;
            dbTrade.netPnlTakerFee = Number(totalTakerPnlPercent.toFixed(4));
            dbTrade.netPnlTakerFeeUsd = Number(totalTakerPnlUsd.toFixed(6));
            dbTrade.feedback = totalPnlPercent > 0 ? 'SUCCESS' : (totalPnlPercent === 0 ? 'BREAKEVEN' : 'FAILED');
            dbTrade.closeReason = dbTrade.closeReason || 'Подтверждённое закрытие синхронизировано локально';
            dbTrade.notes = dbTrade.closeReason;
            
            ctx.saveTradeDB(dbTrade);
            
            if (wasOpen) {
              ctx.sendTelegramMessage(
                `🔔 <b>Синхронизация закрытия сделки</b>\n\n` +
                `Монета: <b>${dbTrade.symbol.replace(/[\/:]/g, '')}</b> была закрыта вручную или по СЛ/ТП на самой бирже.\n` +
                `Терминал синхронизировал эту информацию и перевел сделку в архив.\n` +
                `Финансовый результат зафиксирован: <b>${totalPnlPercent > 0 ? '+' : ''}${totalPnlPercent.toFixed(2)}%</b> (Выход: $${formatPriceStr(clPrice)})`
              ).catch(() => {});
            } else {
              console.log(`[REAL SYNC] Healed trade ${dbTrade.id} successfully. New close price: $${clPrice}, PnL: ${totalPnlPercent.toFixed(2)}%`);
            }
          }
        }
      }

      ctx.setRealPositionsCache({
        data: activePositions,
        lastUpdated: Date.now()
      });
      res.json({ success: true, data: activePositions });
    } catch (e: any) {
      res.status(500).json({ success: false, error: ctx.enrichExchangeError(e) });
    }
  });

  return router;
}
