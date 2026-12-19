import { evaluateExitPolicy, type ExitPolicySettings } from './exitPolicy.ts';
import { getUnifiedTradeClosePnl } from '../quant.ts';
import { getCostModel, getShadowTakerCostModel, roundTripCostPct } from './costModel.ts';
import { DEFAULT_AI_MODEL } from '../config/aiModels.ts';
import { cleanSymbol, findTickerInMap } from '../utils/symbolUtils.ts';
import { safeJsonParse } from '../utils/jsonRepair.ts';
import { getOtePendingCandidates, processOtePendingQueue } from './oteVirtualQueue.ts';
import { updatePatternBlacklistFromStats } from './signalEngine.ts';
import { advanceGapReplay } from './gapReplayRuntime.ts';
import { incFunnel } from './funnelCounters.ts';
import { recordGap, applyPendingGapsToOpenTrades } from './heartbeatService.ts';
import { isEntryPaused } from './entryGate.ts';
import type { GapCandleResult } from './gapCandleFetcher.ts';
import { scheduleLearningCellsRecompute } from './learningCellService.ts';
import { scheduleModelV2RetrainIfNeeded } from './quantModelV2.ts';
import { resolveActiveExchange } from './activeExchange.ts';
import { formatPricePrecision, formatPriceStr } from '../utils/pricePrecision.ts';
import { buildExitPolicyConfig } from './exitPolicyConfig.ts';
import { computeRealEquityUsd, computeTradeRiskUsd, hasOpenOrUnresolvedRealExposure } from './realRiskGuard.ts';

export { buildExitPolicyConfig } from './exitPolicyConfig.ts';
import {
  normalizeOrderId,
  ORDER_OUTCOME_UNKNOWN,
  validateConfirmedFullCloseResult,
  validateConfirmedPartialCloseResult
} from './realTradeEngine.ts';
import {
  aggregateRealTradeClosePnl,
  createActualOrEstimatedCloseEventPnl,
  sanitizeActualExecutionEvidence,
  sanitizeEntryExecutionForTrade,
  type ActualExecutionEvidence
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

function hasUnresolvedCloseState(trade: any): boolean {
  if (!trade || !trade.isReal) return false;
  if (trade.closeNeedsReconciliation === true) return true;
  const cs = String(trade.closeState || '');
  if (cs === 'PENDING' || cs === 'OPEN_UNKNOWN' || cs === 'UNKNOWN') return true;
  if (
    Array.isArray(trade.tpStages) &&
    trade.tpStages.some(
      (st: any) =>
        st &&
        (st.closeNeedsReconciliation === true ||
          st.closeState === 'PENDING' ||
          st.closeState === 'OPEN_UNKNOWN' ||
          st.closeState === 'UNKNOWN')
    )
  ) {
    return true;
  }
  return false;
}

const lastAlivePersistMap = new Map<string, number>();

export function resetLastAlivePersistMapForTest(): void {
  lastAlivePersistMap.clear();
}

export interface VirtualTradeEngineDependencies {
  getVirtualTrades: () => any[];
  getGlobalSettings: () => any;
  getGlobalCcxtTickers: () => Record<string, any>;
  getWsTickers: () => Record<string, any>;
  getGlobalTrueOhlcv: () => Record<string, any>;
  getGlobalMarketPulse: () => { sentiment: string; bias: number };
  getAiKnowledgeBase: () => any[];
  getVirtualBalance: () => number;
  setVirtualBalance: (val: number) => void;
  getStartOfDayRealBalance: () => number;
  setStartOfDayRealBalance: (val: number) => void;
  getStartOfWeekBalance: () => number;
  setStartOfWeekBalance: (val: number) => void;
  isCircuitBreakerActive: () => boolean;
  triggerCircuitBreaker: (reason: string) => Promise<void>;
  onRealBalanceSample?: (equityUsd: number, nowTs?: number) => { tripped: boolean; drawdownPct: number; reason?: string } | void;
  canOpenRealEntry?: (nowTs?: number) => { allowed: boolean; reason?: string };
  sizeAndApproveRealTrade?: (params: { marginUsd: number; leverage: number; slDistFrac: number; openRealTrades: any[]; minNotionalUsd?: number; nowTs?: number }) => { approved: boolean; reason?: string; cappedMarginUsd: number; cappedNotionalUsd: number; maxNotionalUsd: number; perTradeRiskBudgetUsd?: number; remainingAggregateBudgetUsd?: number };
  getRealPositionsCache?: () => { data: any[]; lastUpdated: number };
  getCcxtClient: (config: any) => any;
  fetchCachedRealBalance: (client: any, type: string, force: boolean, context: string) => Promise<any>;
  getLastRealBalanceFetchInfo?: () => {
    fetchedAt: number;
    isFresh: boolean;
    usedFallbackCache: boolean;
    fallbackReason?: string;
  };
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
  fetchGapCandles?: (exchange: any, symbol: string, fromTs: number, toTs: number) => Promise<GapCandleResult>;
  getPublicExchange?: () => any;
  getApiHealth?: () => Record<string, any>;
  commitPaperCloseTx?: (params: { tradeId: string; closeEventId: string; correlationId?: string; closeRatio: number; pnl: number; isFullClose: boolean; tradeUpdates?: any; historyEntry?: any }) => Promise<any>;
  commitPaperDcaTx?: (params: { tradeId: string; dcaAmount: number; updatedTradeFields?: Record<string, any>; historyEntry?: any; correlationId?: string }) => Promise<any>;
}

let lastWeekCheckTime = 0;
let lastRealDrawdownCheckTime = 0;
let loggedFirstRealEquityWithOpenPosition = false;

export function resetVirtualTradeEngineTimersForTest(): void {
  lastWeekCheckTime = 0;
  lastRealDrawdownCheckTime = 0;
  loggedFirstRealEquityWithOpenPosition = false;
}

/**
 * Core Watchdog & Active Trade Lifecycle Manager
 * Handles:
 * - Trailing Stop / Progressive Break-Even
 * - Canonical Exit Policy (PTTP, Timeouts, Hard Stops)
 * - Real and Paper Position PnL calculation and SL/TP triggering
 * - DCA Averaging Grid execution
 * - AI Knowledge Base continuous self-learning evaluation on trade closure
 */
export async function manageActiveTrades(deps: VirtualTradeEngineDependencies): Promise<void> {
  const virtualTrades = deps.getVirtualTrades();
  const globalSettings = deps.getGlobalSettings();
  const wsTickers = deps.getWsTickers();
  const globalCcxtTickers = deps.getGlobalCcxtTickers();
  const globalTrueOhlcv = deps.getGlobalTrueOhlcv();
  const globalMarketPulse = deps.getGlobalMarketPulse();
  const aiKnowledgeBase = deps.getAiKnowledgeBase();

  const pending = getOtePendingCandidates();
  if (pending.length > 0) {
    const currentPrices: Record<string, number> = {};
    for (const c of pending) {
      const t = findTickerInMap(c.symbol, globalCcxtTickers ? globalCcxtTickers['weex'] : undefined);
      if (t && typeof t.last === 'number') currentPrices[c.symbol] = t.last;
    }
    const result = processOtePendingQueue(currentPrices);
    for (const candidate of result.filled) {
      try {
        if (isEntryPaused(undefined, {
          getGlobalTrueOhlcv: deps.getGlobalTrueOhlcv,
          getGlobalSettings: deps.getGlobalSettings,
          getGlobalCcxtTickers: deps.getGlobalCcxtTickers,
          getApiHealth: deps.getApiHealth
        }).paused) {
          console.log(`[OTE PAUSED GUARD] Dropping candidate ${candidate.id} execution: entry paused`);
          try { incFunnel('ote', 'fill_dropped_paused'); } catch {}
          continue;
        }

        const currentOpenCount = Array.isArray(virtualTrades) ? virtualTrades.filter(t => t && t.status === 'OPEN').length : 0;
        const maxVirtualAllowed = Math.min(6, (globalSettings as any)?.maxActivePositionsVirtual ?? 6);
        if (currentOpenCount >= maxVirtualAllowed) {
          console.log(`[OTE VIRTUAL CAPACITY GUARD] Skipping execution for candidate ${candidate.id} (${candidate.symbol}): open trades limit reached (${currentOpenCount}/${maxVirtualAllowed})`);
          continue;
        }

        if (candidate.context && typeof candidate.context.executeVirtualEntry === 'function') {
          await candidate.context.executeVirtualEntry(currentPrices[candidate.symbol]);
        } else {
          console.log(`[OTE VIRTUAL FILLED] Missing executeVirtualEntry in context for candidate ${candidate.id}`);
        }
      } catch (err: any) {
        console.log(`[OTE VIRTUAL FILLED ERROR] Failed to execute entry for candidate ${candidate.id}:`, err?.message || err);
      }
    }
    for (const candidate of result.timedOut) {
      console.log(`[OTE VIRTUAL TIMEOUT] ${candidate.symbol} ${candidate.id}`);
    }
  }

  let openTradesCache: any[] = [];
  if (typeof virtualTrades !== 'undefined' && Array.isArray(virtualTrades)) {
    openTradesCache = virtualTrades.filter(t => t && t.status === 'OPEN');
  }

  // Weekly check for virtual balance reference
  const currentVirtualBalance = deps.getVirtualBalance();
  if (Date.now() - lastWeekCheckTime >= 7 * 24 * 60 * 60 * 1000) {
    deps.setStartOfWeekBalance?.(currentVirtualBalance);
    lastWeekCheckTime = Date.now();
    deps.saveBalanceDB?.();
  }

  // Check real exchange drawdown if api is active (reuses single 60s poll, zero extra HTTP calls)
  try {
    const config = globalSettings.exchangeApiConfig;
    if (config && config.isEnabled && config.apiKey && (Date.now() - lastRealDrawdownCheckTime >= 60000)) {
      const sampleNow = Date.now();
      lastRealDrawdownCheckTime = sampleNow;
      const client = deps.getCcxtClient(config);
      if (client) {
        const defaultType = config.exchange === 'weex' ? 'swap' : 'future';
        // R1: Guard poll MUST request force=true (throttled internally to 60s here / 10s in TM)
        const balance = await deps.fetchCachedRealBalance(client, defaultType, true, 'fetchBalance for daily drawdown check').catch(() => null);
        if (balance) {
          const fetchInfo = deps.getLastRealBalanceFetchInfo?.();
          const isStaleFallbackCache = Boolean(
            fetchInfo && !fetchInfo.isFresh && fetchInfo.fallbackReason !== 'force_throttle'
          );
          const posCache = deps.getRealPositionsCache?.();
          const freshPositions = (posCache && (sampleNow - posCache.lastUpdated <= 90_000)) ? posCache.data : [];
          const openRealTradesList = virtualTrades.filter(hasOpenOrUnresolvedRealExposure);
          const equityDetails = computeRealEquityUsd({
            balance,
            openRealTrades: openRealTradesList,
            realPositions: freshPositions,
            wsTickers: deps.getWsTickers(),
            globalCcxtTickers: deps.getGlobalCcxtTickers(),
            includeUnrealizedPnl: (globalSettings as any).realIncludeUnrealizedPnlInEquity !== false
          });
          const equityUsd = equityDetails.equityUsd;
          const genuineSampleTs = (fetchInfo && fetchInfo.fetchedAt > 0) ? fetchInfo.fetchedAt : sampleNow;

          if (!loggedFirstRealEquityWithOpenPosition && (openRealTradesList.length > 0 || freshPositions.length > 0)) {
            loggedFirstRealEquityWithOpenPosition = true;
            const infoRows = Array.isArray(balance?.info) ? balance.info : [];
            const usdtRow = infoRows.find((r: any) => String(r?.asset || r?.currency || '').toUpperCase() === 'USDT');
            const infoUnrealizePnl = usdtRow?.unrealizePnl !== undefined ? Number(usdtRow.unrealizePnl) : null;
            const positionsUnrealizeSum = freshPositions.reduce((acc: number, p: any) => {
              const raw = p?.unrealizedPnl ?? p?.unrealizePnl ?? p?.info?.unrealizePnl;
              const num = Number(raw);
              return acc + (Number.isFinite(num) ? num : 0);
            }, 0);
            console.log('[REAL EQUITY DIAGNOSTIC]', JSON.stringify({
              total: Number(balance?.USDT?.total ?? balance?.total?.USDT ?? 0),
              infoUnrealizePnl,
              positionsCount: freshPositions.length,
              positionsUnrealizeSum: Number(positionsUnrealizeSum.toFixed(4)),
              openRealTradesCount: openRealTradesList.length,
              equitySource: equityDetails.source,
              unrealizedPnlUsed: equityDetails.unrealizedPnlUsd,
              equityUsd
            }));
          }

          // R1: Never refresh RealRiskGuard equity timestamp on error/429/TTL cache hits
          if (!isStaleFallbackCache && deps.onRealBalanceSample && equityUsd > 0) {
            const guardRes = deps.onRealBalanceSample(equityUsd, genuineSampleTs);
            if (guardRes && guardRes.tripped && !deps.isCircuitBreakerActive()) {
              await deps.triggerCircuitBreaker(guardRes.reason || `RealRiskGuard Drawdown Limit breached! Equity: ${equityUsd.toFixed(2)} USDT`);
            }
          }
          if (!isStaleFallbackCache && !deps.isCircuitBreakerActive()) {
            let startOfDayRealBalance = deps.getStartOfDayRealBalance();
            if (startOfDayRealBalance <= 0) {
              deps.setStartOfDayRealBalance(equityUsd);
            } else if (equityUsd > 0) {
              const realDeltaPercent = ((equityUsd - startOfDayRealBalance) / startOfDayRealBalance) * 100;
              if (realDeltaPercent <= -3.0) {
                await deps.triggerCircuitBreaker(`Real Account Drawdown Limit (-3.0%) breached! Equity: ${equityUsd.toFixed(2)} USDT (Day start: ${startOfDayRealBalance.toFixed(2)} USDT)`);
              }
            }
          }
        }
      }
    }
  } catch (err: any) {
    // Avoid active console spamming
  }

  if (openTradesCache.length === 0) return;
  let hasChanges = false;

  for (const trade of openTradesCache) {
    if (trade.isReal) sanitizeEntryExecutionForTrade(trade);
    if (trade.isClosing) continue;

    // External manual exchange positions are never touched
    if (trade.isExternal || trade.isExchangeManual || trade.mode === 'EXTERNAL' || trade.id?.toString().includes('-external')) {
      continue;
    }

    // Fail-closed recovery & reconciliation guard for real trades with unresolved close intents
    if (trade.isReal && trade.status === 'OPEN') {
      let recoveredPending = false;
      if (trade.closeState === 'PENDING') {
        trade.closeState = 'OPEN_UNKNOWN';
        trade.needsReconciliation = true;
        trade.closeNeedsReconciliation = true;
        if (!trade.closeReason) {
          trade.closeReason = 'PENDING_CLOSE_REQUIRES_RECONCILIATION';
        }
        recoveredPending = true;
      }
      if (Array.isArray(trade.tpStages)) {
        for (const st of trade.tpStages) {
          if (st && st.closeState === 'PENDING') {
            st.closeState = 'OPEN_UNKNOWN';
            st.closeNeedsReconciliation = true;
            if (!st.closeReason) {
              st.closeReason = 'PENDING_PARTIAL_CLOSE_REQUIRES_RECONCILIATION';
            }
            trade.needsReconciliation = true;
            trade.closeNeedsReconciliation = true;
            recoveredPending = true;
          }
        }
      }
      if (recoveredPending) {
        trade.isClosing = false;
        try {
          await deps.saveTradeDB(trade, true);
        } catch {}
        hasChanges = true;
      }
      if (hasUnresolvedCloseState(trade)) {
        continue;
      }
    }

    // 2.1 Update lastAliveAt in memory for open virtual trades (throttled DB write once per 60s)
    if (!trade.isReal && trade.status === 'OPEN') {
      const nowAlive = Date.now();
      trade.lastAliveAt = nowAlive;
      const lastPersist = lastAlivePersistMap.get(trade.id) || 0;
      if (nowAlive - lastPersist >= 60000) {
        lastAlivePersistMap.set(trade.id, nowAlive);
        hasChanges = true;
        try { deps.saveTradeDB(trade); } catch {}
      }
    }

    // Grace period: Don't check for closing if trade was opened less than 5s ago
    if (Date.now() - (trade.openTime || 0) < 5000) continue;

    // Periodic synchronization of SL/TP on the real exchange in case of previous network failure
    if (trade.isReal && (!trade.isExchangeSlTpSynced || trade.needsSlTpSync)) {
      const now = Date.now();
      const lastSyncTime = (trade as any).lastSlTpSyncTime || 0;
      if (now - lastSyncTime >= 20000) {
        (trade as any).lastSlTpSyncTime = now;
        console.log(`[WATCHDOG EXCHANGE SL/TP SYNC] Attempting periodic SL/TP sync for ${trade.symbol} (ID: ${trade.id}). SL: ${trade.stopLoss}, TP: ${trade.takeProfit}`);
        deps.setRealTradeSlTpOnExchange(trade.symbol, trade.side, trade.stopLoss, trade.takeProfit)
          .then(success => {
            if (success) {
              trade.isExchangeSlTpSynced = true;
              trade.needsSlTpSync = false;
              deps.saveTradeDB(trade);
              console.log(`[WATCHDOG EXCHANGE SL/TP SYNC] Successfully synced SL/TP for ${trade.symbol}`);
            } else {
              console.log(`[WATCHDOG EXCHANGE SL/TP SYNC] Sync returned false for ${trade.symbol}, will retry.`);
            }
          })
          .catch(err => {
            console.log(`[WATCHDOG EXCHANGE SL/TP SYNC FAILED] for ${trade.symbol}:`, err.message || err);
          });
      }
    }

    const symbol = trade.symbol;
    let gapOutcome: any = undefined;

    // A4 (1). Gap replay advance for virtual trades
    if (!trade.isReal && trade.gapReplayStatus === 'PENDING' && (globalSettings as any).gapReplayEnabled !== false) {
      try {
        const exitCfg = buildExitPolicyConfig(globalSettings, trade);
        const weexEx = (deps.getPublicExchange ? deps.getPublicExchange() : null) || (deps.getCcxtClient ? deps.getCcxtClient({ exchange: 'weex' }) : null);
        const advRes = advanceGapReplay(trade, weexEx, exitCfg, Date.now(), deps.fetchGapCandles);
        if (advRes.kind === 'WAIT') {
          continue; // Candles are still fetching in background
        } else if (advRes.kind === 'READY' && advRes.outcome) {
          gapOutcome = advRes.outcome;
          // Apply partial close events
          if (gapOutcome.events && Array.isArray(gapOutcome.events)) {
            for (const ev of gapOutcome.events) {
              if (ev.type === 'PARTIAL_CLOSE') {
                if (typeof ev.stageIndex === 'number' && trade.tpStages && trade.tpStages[ev.stageIndex]) {
                  trade.tpStages[ev.stageIndex].executed = true;
                }
                if (typeof ev.amountClosed === 'number') {
                  trade.amount = Number(Math.max(0, trade.amount - ev.amountClosed).toFixed(2));
                }
                if (!trade.history) trade.history = [];
                trade.history.push({ time: ev.time, type: 'CLOSE', price: ev.price, amount: ev.amountClosed || 0 });
                if (ev.newStopLoss) {
                  trade.stopLoss = ev.newStopLoss;
                }
                trade.isProtected = true;
                hasChanges = true;
              } else if (ev.type === 'BREAKEVEN' || ev.type === 'LADDER' || ev.type === 'MOVE_STOP') {
                if (ev.newStopLoss) {
                  trade.stopLoss = ev.newStopLoss;
                  trade.isProtected = true;
                  hasChanges = true;
                }
              }
            }
          }
        }
      } catch (err: any) {
        console.warn(`[WATCHDOG GAP REPLAY ADVANCE ERROR] for ${trade.symbol}:`, err?.message || err);
      }
    }

    let currentPrice = 0;
    let staleSeen = false;
    const nowForStale = Date.now();
    const stalePriceGuardMs = (globalSettings as any).stalePriceGuardMs ?? 60000;

    const activeEx = resolveActiveExchange(globalSettings);            // 'weex'
    const wsKey = activeEx.charAt(0).toUpperCase() + activeEx.slice(1); // 'Weex'
    const wsExMap = wsTickers ? (wsTickers[activeEx.toUpperCase()] || wsTickers[wsKey]) : undefined;

    // 1. WebSocket search
    const tWs = wsExMap ? findTickerInMap(symbol, wsExMap) : undefined;
    if (tWs) {
      if (stalePriceGuardMs > 0 && typeof tWs.timestamp === 'number' && (nowForStale - tWs.timestamp > stalePriceGuardMs)) {
        currentPrice = 0;
        staleSeen = true;
      } else {
        currentPrice = tWs.last || tWs.bid || tWs.close || 0;
      }
    }

    // 2. CCXT Cache fallback
    if (currentPrice <= 0) {
      const tCcxt = globalCcxtTickers ? findTickerInMap(symbol, globalCcxtTickers[activeEx]) : undefined;
      if (tCcxt) {
        if (stalePriceGuardMs > 0 && typeof tCcxt.timestamp === 'number' && (nowForStale - tCcxt.timestamp > stalePriceGuardMs)) {
          currentPrice = 0;
          staleSeen = true;
        } else {
          currentPrice = tCcxt.last || tCcxt.bid || tCcxt.close || 0;
        }
      }
    }

    if (staleSeen && currentPrice <= 0) {
      if (!trade.stalePriceSince) trade.stalePriceSince = nowForStale;
      try { incFunnel('watchdog', 'stale_price_skip'); } catch {}
    }

    if (currentPrice <= 0) continue;

    if (trade.stalePriceSince) {
      const staleDurationSec = (nowForStale - trade.stalePriceSince) / 1000;
      if (staleDurationSec > 30) {
        try {
          recordGap('STALE_FEED', trade.stalePriceSince, nowForStale, { symbol: trade.symbol, staleDurationSec });
          applyPendingGapsToOpenTrades([trade], deps.saveTradeDB);
        } catch {}
      }
      trade.stalePriceSince = undefined;

      if (!trade.isReal && trade.gapReplayStatus === 'PENDING' && (globalSettings as any).gapReplayEnabled !== false) {
        try {
          const exitCfg = buildExitPolicyConfig(globalSettings, trade);
          const weexEx = (deps.getPublicExchange ? deps.getPublicExchange() : null) || (deps.getCcxtClient ? deps.getCcxtClient({ exchange: 'weex' }) : null);
          advanceGapReplay(trade, weexEx, exitCfg, Date.now(), deps.fetchGapCandles);
        } catch {}
        continue;
      }
    }

    // Update trade price in memory (explicitly handle missing/zero initial trade.currentPrice to avoid NaN bypass)
    if (!trade.currentPrice || trade.currentPrice <= 0 || Math.abs(trade.currentPrice - currentPrice) / currentPrice > 0.0001) {
      trade.currentPrice = currentPrice;
      hasChanges = true;
    }

    // Highest/Lowest tracking
    if (!trade.highestPrice || currentPrice > trade.highestPrice) trade.highestPrice = currentPrice;
    if (!trade.lowestPrice || currentPrice < trade.lowestPrice) trade.lowestPrice = currentPrice;

    const unleveragedPnlNow = trade.side === 'SHORT'
      ? ((trade.entryPrice - currentPrice) / trade.entryPrice) * 100
      : ((currentPrice - trade.entryPrice) / trade.entryPrice) * 100;
    const leveragedPnlNow = unleveragedPnlNow * trade.leverage;
    const activeCostModel = getCostModel(globalSettings);
    const estCostMarginPct = roundTripCostPct(activeCostModel) * 100 * (trade.leverage || 1);
    const pnlNow = leveragedPnlNow - estCostMarginPct;

    // --- PROFESSIONAL TRAILING TAKE PROFIT (PTTP) ---
    if ((trade as any).maxReachedUnleveragedPnl === undefined) {
      (trade as any).maxReachedUnleveragedPnl = Math.max(0, unleveragedPnlNow);
    } else if (unleveragedPnlNow > (trade as any).maxReachedUnleveragedPnl) {
      (trade as any).maxReachedUnleveragedPnl = unleveragedPnlNow;
      hasChanges = true;
    }

    const maxUnleveragedReached = (trade as any).maxReachedUnleveragedPnl || 0;
    let shouldClose = false;
    let reason = '';

    // A4 (2). If gap replay reached a terminal exit, apply it immediately
    if (gapOutcome && gapOutcome.terminal) {
      shouldClose = true;
      reason = `Gap replay: ${gapOutcome.terminal.reason}`;
      const terminalCode = gapOutcome.terminal.closeReasonCode || gapOutcome.terminal.kind;
      trade.closeReasonCode = (terminalCode === 'FULL_CLOSE' ? 'TAKE_PROFIT' : (terminalCode === 'EMERGENCY_FULL_CLOSE' ? 'EMERGENCY_HARD_STOP' : terminalCode));
      trade.closedByGapReplay = true;
      trade.gapReplayEventTime = gapOutcome.terminal.eventTime;
      trade.gapReplayTimeframe = (globalSettings as any).gapReplayTimeframe || '1m';
      trade.gapReplayApprox = true;
    } else if (gapOutcome && (!gapOutcome.events || gapOutcome.events.length === 0)) {
      trade.gapReplayStatus = 'DONE';
      trade.gapReplayNoHit = true;
    }

    // Update Stop-Loss anti-wick timer BEFORE canonical exit evaluation so 1-tick wicks do not bypass slViolationSeconds
    const requiredSlSeconds = trade.isReal ? 25 : 5;
    if (trade.stopLoss && trade.stopLoss > 0) {
      let isSlExceededBeforeEval = false;
      if (trade.side === 'SHORT' && currentPrice >= trade.stopLoss) {
        isSlExceededBeforeEval = true;
      } else if (trade.side === 'LONG' && currentPrice <= trade.stopLoss) {
        isSlExceededBeforeEval = true;
      }
      if (isSlExceededBeforeEval) {
        trade.slViolationSeconds = (trade.slViolationSeconds || 0) + 1;
      } else {
        trade.slViolationSeconds = 0;
      }
    }

    // Canonical Deterministic Exit Policy Evaluation
    const exitPolicyConfig = buildExitPolicyConfig(globalSettings, trade);
    const canonicalExitDecision = evaluateExitPolicy(
      {
        id: String(trade.id),
        symbol: trade.symbol,
        side: trade.side,
        entryPrice: trade.entryPrice,
        currentPrice,
        highestPrice: trade.highestPrice,
        lowestPrice: trade.lowestPrice,
        amount: trade.amount,
        leverage: trade.leverage || 1,
        stopLoss: trade.stopLoss,
        takeProfit: trade.takeProfit,
        tpStages: trade.tpStages,
        pnl: pnlNow,
        pnlPercent: pnlNow,
        createdAt: trade.openTime || (trade as any).createdAt || Date.now(),
        manualCloseRequested: (trade as any).manualCloseRequested
      },
      {
        currentPrice,
        bid: currentPrice * 0.9995,
        ask: currentPrice * 1.0005,
        estimatedFeePct: exitPolicyConfig.estimatedFeePct,
        estimatedSlippagePct: exitPolicyConfig.estimatedSlippagePct,
        currentTime: Date.now()
      },
      exitPolicyConfig
    );

    if ((canonicalExitDecision.kind === 'FULL_CLOSE' || canonicalExitDecision.kind === 'EMERGENCY_FULL_CLOSE') && !shouldClose) {
      if (canonicalExitDecision.reasonCode === 'STOP_LOSS' && (trade.slViolationSeconds || 0) < requiredSlSeconds) {
        // Hold through temporary 1-tick wick until anti-wick confirmation duration elapses
      } else {
        shouldClose = true;
        reason = canonicalExitDecision.reasonText;
        (trade as any).closeReasonCode = canonicalExitDecision.reasonCode;
      }
    } else if (canonicalExitDecision.kind === 'PARTIAL_CLOSE' && !shouldClose) {
      const stageIdx = canonicalExitDecision.stageIndex ?? 0;
      const ratioToClose = canonicalExitDecision.closeRatio ?? 0.25;
      let closedAmount = Number((trade.amount * ratioToClose).toFixed(2));
      let partialClosePrice = currentPrice;
      let actualRatioClosed = ratioToClose;
      let realExecuted = trade.isReal ? false : true;
      let confirmedPartialCloseExecution: ActualExecutionEvidence | undefined;
      let confirmedPartialClosedContracts = 0;

      if (trade.isReal) {
        if (globalSettings.isAiPartialCloseRealEnabled === false) {
          console.log(`[WATCHDOG MULTI-TP REAL BYPASS] Real partial close for ${trade.symbol} bypassed because isAiPartialCloseRealEnabled is false.`);
          deps.sendTelegramMessage(`🎯 <b>[Настройки] Фиксация Multi-TP пропущена</b>\n\nМонета: <b>${trade.symbol.replace(/[\/:]/g, '')}</b>\nУровень ТР достигнут (${(ratioToClose * 100).toFixed(0)}%), но частичная фиксация отключена в настройках.`);
          realExecuted = false;
        } else if (hasUnresolvedCloseState(trade)) {
          realExecuted = false;
        } else {
          const closeAttemptId = `pclose_${trade.id}_s${stageIdx}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
          const stageObj = Array.isArray(trade.tpStages) ? trade.tpStages[stageIdx] : undefined;
          const prevTradeCloseAttemptId = trade.closeAttemptId;
          const prevTradeCloseKind = trade.closeKind;
          const prevTradeCloseStageIndex = trade.closeStageIndex;
          const prevTradeCloseRequestedAt = trade.closeRequestedAt;
          const prevStageSnapshot = stageObj ? { ...stageObj } : undefined;

          trade.closeAttemptId = closeAttemptId;
          trade.closeState = 'PENDING';
          trade.closeKind = 'PARTIAL';
          trade.closeStageIndex = stageIdx;
          trade.closeRequestedAt = Date.now();
          trade.closeNeedsReconciliation = false;
          if (stageObj) {
            stageObj.closeAttemptId = closeAttemptId;
            stageObj.closeState = 'PENDING';
            stageObj.closeStageIndex = stageIdx;
            stageObj.closeRequestedAt = trade.closeRequestedAt;
            stageObj.closeNeedsReconciliation = false;
          }

          let intentSaved = false;
          try {
            await deps.saveTradeDB(trade, true);
            intentSaved = true;
          } catch (saveErr: any) {
            const safeSaveErr = sanitizeCloseError(saveErr) || 'DURABLE_CLOSE_INTENT_SAVE_FAILED';
            trade.closeState = 'NOT_EXECUTED';
            trade.closeNeedsReconciliation = false;
            trade.closeReason = 'DURABLE_CLOSE_INTENT_SAVE_FAILED';
            trade.closeError = safeSaveErr;
            trade.closeAttemptId = prevTradeCloseAttemptId;
            trade.closeKind = prevTradeCloseKind;
            trade.closeStageIndex = prevTradeCloseStageIndex;
            trade.closeRequestedAt = prevTradeCloseRequestedAt;
            if (stageObj && prevStageSnapshot) {
              Object.assign(stageObj, prevStageSnapshot, {
                closeState: 'NOT_EXECUTED',
                closeNeedsReconciliation: false,
                closeReason: 'DURABLE_CLOSE_INTENT_SAVE_FAILED',
                closeError: safeSaveErr
              });
            }
            realExecuted = false;
          }

          if (intentSaved) {
            let resPc: any;
            let partialThrownErr: any = null;
            try {
              console.log(`[WATCHDOG MULTI-TP REAL EXE] Partial close of ${ratioToClose * 100}% on exchange for ${trade.symbol}...`);
              resPc = await deps.executeRealPartialCloseOnExchange(trade.symbol, trade.side, ratioToClose, {
                closeAttemptId,
                correlationId: trade.correlationId
              });
            } catch (e: any) {
              partialThrownErr = e;
              console.log(`[WATCHDOG MULTI-TP REAL EXE] Failed to execute partial TP order for ${trade.symbol}:`, e?.message || e);
            }

            const partialOrderId = resPc ? normalizeOrderId(resPc.orderId) : undefined;
            const validationPc = partialThrownErr
              ? { ok: false as const, reason: ORDER_OUTCOME_UNKNOWN }
              : validateConfirmedPartialCloseResult(resPc);
            const strictFilled =
              typeof resPc?.filledContracts === 'number' && Number.isFinite(resPc.filledContracts) && resPc.filledContracts > 0
                ? resPc.filledContracts
                : undefined;
            const strictRemaining =
              typeof resPc?.remainingContracts === 'number' && Number.isFinite(resPc.remainingContracts) && resPc.remainingContracts >= 0
                ? resPc.remainingContracts
                : undefined;

            if (validationPc.ok) {
              const confirmedPartialId = validationPc.orderId;
              const filledNum = validationPc.filledContracts;
              const remainingNum = validationPc.remainingContracts;
              partialClosePrice = validationPc.closePrice;
              confirmedPartialClosedContracts = filledNum;
              const sanitizedCloseExecution = sanitizeActualExecutionEvidence(resPc.closeExecution);
              confirmedPartialCloseExecution = sanitizedCloseExecution?.orderId === confirmedPartialId
                ? sanitizedCloseExecution
                : undefined;
              const prevAmount = Number(trade.amount || 0);
              const totalPreContracts = filledNum + remainingNum;
              actualRatioClosed = totalPreContracts > 0 ? Math.min(1, filledNum / totalPreContracts) : ratioToClose;
              closedAmount = Number((prevAmount * actualRatioClosed).toFixed(2));
              realExecuted = true;

              const confirmedAt = Date.now();
              trade.closeState = 'CONFIRMED_PARTIAL_CLOSE';
              trade.closeOrderId = confirmedPartialId;
              trade.closePrice = partialClosePrice;
              trade.closePriceSource = 'ACTUAL_FILL';
              if (typeof resPc.requestedContracts === 'number') {
                trade.requestedContracts = resPc.requestedContracts;
              }
              trade.filledContracts = filledNum;
              trade.remainingContracts = remainingNum;
              trade.closeConfirmedAt = confirmedAt;
              trade.closeNeedsReconciliation = false;
              if (confirmedPartialCloseExecution) trade.closeExecution = confirmedPartialCloseExecution;
              if (resPc.warning) {
                trade.closeWarning = sanitizeCloseError(resPc.warning);
              }

              if (stageObj) {
                stageObj.closeState = 'CONFIRMED_PARTIAL_CLOSE';
                stageObj.closeOrderId = confirmedPartialId;
                stageObj.closePrice = partialClosePrice;
                stageObj.requestedContracts = resPc.requestedContracts;
                stageObj.filledContracts = filledNum;
                stageObj.remainingContracts = remainingNum;
                stageObj.closeConfirmedAt = confirmedAt;
                stageObj.closeNeedsReconciliation = false;
                if (confirmedPartialCloseExecution) stageObj.closeExecution = confirmedPartialCloseExecution;
              }

              console.log(`[WATCHDOG MULTI-TP REAL EXE] Partial close completed. Fill Price: $${partialClosePrice}. Scheduling SL/TP re-sync in 5s...`);
              setTimeout(() => {
                if (trade.stopLoss) {
                  trade.isExchangeSlTpSynced = false;
                  trade.needsSlTpSync = true;
                  deps.saveTradeDB(trade, true);
                  deps.setRealTradeSlTpOnExchange(trade.symbol, trade.side, trade.stopLoss, trade.takeProfit)
                    .then(success => {
                      if (success) {
                        trade.isExchangeSlTpSynced = true;
                        trade.needsSlTpSync = false;
                        deps.saveTradeDB(trade, true);
                      }
                    })
                    .catch(err => {
                      console.log('[WATCHDOG MULTI-TP SL RE-SYNC ERR]:', err.message);
                    });
                }
              }, 5000);
            } else if (!partialThrownErr && resPc && resPc.executionState === 'NOT_EXECUTED' && resPc.needsReconciliation === false) {
              realExecuted = false;
              trade.closeState = 'NOT_EXECUTED';
              trade.closeNeedsReconciliation = false;
              trade.closeReason = resPc.reason || 'PARTIAL_CLOSE_NOT_EXECUTED';
              trade.closeError = sanitizeCloseError(resPc.error);
              if (stageObj) {
                stageObj.closeState = 'NOT_EXECUTED';
                stageObj.closeNeedsReconciliation = false;
                stageObj.closeReason = trade.closeReason;
                stageObj.closeError = trade.closeError;
              }
              try {
                await deps.saveTradeDB(trade, true);
              } catch {}
              hasChanges = true;
            } else {
              realExecuted = false;
              const isMalformed = !partialThrownErr && resPc?.success === true;
              const failReason = resPc?.reason || (isMalformed ? 'MALFORMED_PARTIAL_CLOSE_CONFIRMATION' : ORDER_OUTCOME_UNKNOWN);
              const failErr = sanitizeCloseError(partialThrownErr || resPc?.error) || failReason;

              trade.closeState = 'OPEN_UNKNOWN';
              trade.needsReconciliation = true;
              trade.closeNeedsReconciliation = true;
              if (partialOrderId) trade.closeOrderId = partialOrderId;
              trade.closeReason = failReason;
              trade.closeError = failErr;
              if (typeof resPc?.requestedContracts === 'number' && Number.isFinite(resPc.requestedContracts)) {
                trade.requestedContracts = resPc.requestedContracts;
              }
              if (strictFilled !== undefined) trade.filledContracts = strictFilled;
              if (strictRemaining !== undefined) trade.remainingContracts = strictRemaining;
              if (resPc?.warning) trade.closeWarning = sanitizeCloseError(resPc.warning);

              if (stageObj) {
                stageObj.closeState = 'OPEN_UNKNOWN';
                stageObj.closeNeedsReconciliation = true;
                if (partialOrderId) stageObj.closeOrderId = partialOrderId;
                stageObj.closeReason = failReason;
                stageObj.closeError = failErr;
              }
              try {
                await deps.saveTradeDB(trade, true);
              } catch {}
              hasChanges = true;
            }
          }
        }
      }

      if (!trade.isReal || realExecuted) {
        if (trade.tpStages && trade.tpStages[stageIdx]) {
          trade.tpStages[stageIdx].executed = true;
        }
        const prevAmount = Number(trade.amount || 0);
        if (!trade.initialAmount) trade.initialAmount = prevAmount;
        if (!trade.initialMargin) trade.initialMargin = Number((trade.margin ?? prevAmount).toFixed(2));

        const partialCostModel = getCostModel(globalSettings);
        const partialRes = getUnifiedTradeClosePnl(trade.side, trade.entryPrice, partialClosePrice, closedAmount, trade.leverage, partialCostModel);
        const partialEventPnl = trade.isReal
          ? createActualOrEstimatedCloseEventPnl({
              side: trade.side,
              entryPrice: trade.entryPrice,
              closePrice: partialClosePrice,
              closedAmount,
              leverage: trade.leverage,
              closedContracts: confirmedPartialClosedContracts,
              entryExecution: trade.entryExecution,
              closeExecution: confirmedPartialCloseExecution,
              estimate: () => partialRes
            })
          : { realizedPnlUsd: partialRes.pnlUsd };
        const isVirtualCredit = !(trade as any).isAutoLearning && !trade.isReal;

        trade.amount = Number(Math.max(0, prevAmount - closedAmount).toFixed(2));
        trade.margin = trade.amount;
        if (!trade.history) trade.history = [];
        const partialHistoryEntry = {
          time: Date.now(),
          type: 'CLOSE' as any,
          price: partialClosePrice,
          amount: closedAmount,
          ...partialEventPnl,
          creditedOnPartial: isVirtualCredit
        };
        trade.history.push(partialHistoryEntry);

        if (canonicalExitDecision.newStopLoss) {
          trade.stopLoss = canonicalExitDecision.newStopLoss;
          trade.isProtected = true;
        }

        if (isVirtualCredit) {
          if (deps.commitPaperCloseTx) {
            const closeRatioFrac = prevAmount > 0 ? Math.min(1, closedAmount / prevAmount) : actualRatioClosed;
            const tx = await deps.commitPaperCloseTx({
              tradeId: trade.id,
              closeEventId: `PARTIAL_WD_${trade.id}_S${stageIdx}_${Date.now()}`,
              correlationId: trade.correlationId,
              closeRatio: closeRatioFrac,
              pnl: partialRes.pnlUsd,
              isFullClose: false,
              tradeUpdates: {
                amount: trade.amount,
                margin: trade.margin,
                initialAmount: trade.initialAmount,
                initialMargin: trade.initialMargin,
                tpStages: trade.tpStages,
                stopLoss: trade.stopLoss,
                isProtected: trade.isProtected,
                history: trade.history
              }
            });
            if (tx && tx.success) {
              deps.setVirtualBalance(tx.newBalance);
            } else {
              deps.setVirtualBalance(Number((deps.getVirtualBalance() + closedAmount + partialRes.pnlUsd).toFixed(2)));
              deps.saveBalanceDB();
            }
          } else {
            deps.setVirtualBalance(Number((deps.getVirtualBalance() + closedAmount + partialRes.pnlUsd).toFixed(2)));
            deps.saveBalanceDB();
          }
        }

        if (trade.isReal) {
          deps.sendTelegramMessage(`🎯 <b>Multi-TP Шаг #${stageIdx + 1} Достигнут (закрыто ${(actualRatioClosed * 100).toFixed(0)}%)!</b>\n\nМонета: <b>${trade.symbol.replace(/[\/:]/g, '')}</b>\nЦена: $${formatPriceStr(partialClosePrice)}\nСЛ перенесен: $${formatPriceStr(trade.stopLoss)}`);
        }

        await deps.saveTradeDB(trade, true);
        hasChanges = true;
      }
    } else if (canonicalExitDecision.kind === 'MOVE_STOP' && canonicalExitDecision.newStopLoss) {
      trade.stopLoss = canonicalExitDecision.newStopLoss;
      trade.isProtected = true;
      await deps.saveTradeDB(trade, true);
      hasChanges = true;
    }

    if (shouldClose && trade.isReal && reason.startsWith('PTTP')) {
      (trade as any).pendingCloseTelegramKind = 'PTTP';
    }

    const unleveragedPnl = (Math.abs(currentPrice - trade.entryPrice) / trade.entryPrice) * 100;

    // Break-Even Trailing after DCA (DCA Break-Even Safeguard: locks break-even when price recovers to average entry)
    if ((trade as any).dcaAveraged && !(trade as any).dcaBreakEvenSet && !shouldClose) {
      const isPriceAtOrAboveEntry = trade.side === 'LONG'
        ? currentPrice >= trade.entryPrice * 0.9998
        : currentPrice <= trade.entryPrice * 1.0002;

      if (isPriceAtOrAboveEntry || pnlNow >= 0.2) {
        const rawBe = trade.side === 'SHORT'
          ? (trade.entryPrice * 0.9995)
          : (trade.entryPrice * 1.0005);
        const breakevenPrice = formatPricePrecision(rawBe);
        trade.stopLoss = breakevenPrice;
        trade.isProtected = true;
        (trade as any).dcaBreakEvenSet = true;
        await deps.saveTradeDB(trade, true);
        if (trade.isReal) {
          deps.sendTelegramMessage(`🛡️ <b>[DCA Break-Even Guard] Защита позиции в безубыток</b>\n\nМонета: <b>${trade.symbol}</b>\nУсредненный вход: $${trade.entryPrice}\nНовый SL: $${breakevenPrice}\n<i>Позиция после усреднения защищена в безубыток для исключения повторного падения на увеличенном объеме.</i>`);
          if (deps.setRealTradeSlTpOnExchange) {
            deps.setRealTradeSlTpOnExchange(trade.symbol, trade.side, trade.stopLoss, trade.takeProfit).catch(() => {});
          }
        }
        hasChanges = true;
      }
    }

    // Защита позиции в безубыток (Breakeven Guard):
    // Согласно правилу AGENTS.md: подтягивать SL в зону безубытка (+0.35%) при устойчивом движении цены
    // в нашу пользу на >= +1.50% без плеча (или >= +5.50% чистого PnL с плечом).
    // Это дает позиции полноценное пространство для дыхания (1.15% буфер от текущей цены) и исключает
    // преждевременное выбивание по рыночному шуму на пути к целям TP1-TP4.
    if ((unleveragedPnlNow >= 1.50 || pnlNow >= 5.50) && !trade.isProtected && !shouldClose) {
      const breakevenPrice = formatPricePrecision(trade.side === 'SHORT'
        ? trade.entryPrice * 0.9965
        : trade.entryPrice * 1.0035);

      const shouldUpdateSl = !trade.stopLoss || (
        trade.side === 'SHORT' ? breakevenPrice < trade.stopLoss : breakevenPrice > trade.stopLoss
      );

      if (shouldUpdateSl) {
        trade.stopLoss = breakevenPrice;
        trade.isProtected = true;
        deps.saveTradeDB(trade, true);
        if (trade.isReal) {
          deps.sendTelegramMessage(`🛡️ <b>Adaptive Watchdog: Break-even Protected</b>\n\nSymbol: ${trade.symbol}\nProfit: +${pnlNow.toFixed(2)}% (Unleveraged: +${unleveragedPnlNow.toFixed(2)}%)\nNew SL: $${formatPriceStr(breakevenPrice)}`);
          if (deps.setRealTradeSlTpOnExchange) {
            deps.setRealTradeSlTpOnExchange(trade.symbol, trade.side, trade.stopLoss, trade.takeProfit).catch(err => {
              console.log('[WATCHDOG BE SL SYNC ERR]:', err.message);
            });
          }
        }
        hasChanges = true;
      }
    }

    // Progressive Trailing Break-Even Ladder
    if (!shouldClose) {
      const currentProtLevel = (trade as any).protectionLevel || 0;
      const safeLev = Math.max(1, Number(trade.leverage || 1));
      if (pnlNow >= 6.0 && currentProtLevel < 1) {
        const lockProfitPrice = formatPricePrecision(trade.side === 'SHORT'
          ? trade.entryPrice * (1 - (2.0 / safeLev) / 100)
          : trade.entryPrice * (1 + (2.0 / safeLev) / 100));
        const isBetterSl = !trade.stopLoss || trade.stopLoss <= 0 || (
          trade.side === 'SHORT' ? lockProfitPrice < trade.stopLoss : lockProfitPrice > trade.stopLoss
        );
        (trade as any).protectionLevel = 1;
        if (isBetterSl) {
          trade.stopLoss = lockProfitPrice;
          trade.isProtected = true;
          deps.saveTradeDB(trade, true);
          if (trade.isReal) {
            deps.sendTelegramMessage(`🛡️ <b>[Adaptive Watchdog - Tier 1] Locking Profits</b>\n\nМонета: <b>${trade.symbol}</b>\nПрофит: +${pnlNow.toFixed(2)}%\nНовый SL (Защита +2% прибыли): $${formatPriceStr(trade.stopLoss)}`);
            if (deps.setRealTradeSlTpOnExchange) {
              deps.setRealTradeSlTpOnExchange(trade.symbol, trade.side, trade.stopLoss, trade.takeProfit).catch(err => {
                console.log('[WATCHDOG TIER1 SL SYNC ERR]:', err.message);
              });
            }
          }
          hasChanges = true;
        }
      } else if (pnlNow >= 12.0 && currentProtLevel < 2) {
        const lockProfitPrice = formatPricePrecision(trade.side === 'SHORT'
          ? trade.entryPrice * (1 - (5.0 / safeLev) / 100)
          : trade.entryPrice * (1 + (5.0 / safeLev) / 100));
        const isBetterSl = !trade.stopLoss || trade.stopLoss <= 0 || (
          trade.side === 'SHORT' ? lockProfitPrice < trade.stopLoss : lockProfitPrice > trade.stopLoss
        );
        (trade as any).protectionLevel = 2;
        if (isBetterSl) {
          trade.stopLoss = lockProfitPrice;
          trade.isProtected = true;
          deps.saveTradeDB(trade, true);
          if (trade.isReal) {
            deps.sendTelegramMessage(`🛡️ <b>[Adaptive Watchdog - Tier 2] Locking High Profits</b>\n\nМонета: <b>${trade.symbol}</b>\nПрофит: +${pnlNow.toFixed(2)}%\nНовый SL (Защита +5% прибыли): $${formatPriceStr(trade.stopLoss)}`);
            if (deps.setRealTradeSlTpOnExchange) {
              deps.setRealTradeSlTpOnExchange(trade.symbol, trade.side, trade.stopLoss, trade.takeProfit).catch(err => {
                console.log('[WATCHDOG TIER2 SL SYNC ERR]:', err.message);
              });
            }
          }
          hasChanges = true;
        }
      }
    }

    // Stop Loss trigger check (slViolationSeconds already incremented once above before canonical exit evaluation)
    if (trade.stopLoss && trade.stopLoss > 0 && !shouldClose) {
      let isSlExceeded = false;
      if (trade.side === 'SHORT' && currentPrice >= trade.stopLoss) {
        isSlExceeded = true;
      } else if (trade.side === 'LONG' && currentPrice <= trade.stopLoss) {
        isSlExceeded = true;
      }

      if (isSlExceeded && (trade.slViolationSeconds || 0) >= requiredSlSeconds) {
        shouldClose = true;
        reason = `Stop Loss Hit at ${currentPrice} (SL was ${trade.stopLoss})`;
        (trade as any).closeReasonCode = 'STOP_LOSS';
      }
    }

    // Take Profit check
    if (trade.takeProfit && trade.takeProfit > 0 && !shouldClose) {
      let isTpExceeded = false;
      if (trade.side === 'SHORT' && currentPrice <= trade.takeProfit) {
        isTpExceeded = true;
      } else if (trade.side === 'LONG' && currentPrice >= trade.takeProfit) {
        isTpExceeded = true;
      }

      if (isTpExceeded) {
        shouldClose = true;
        reason = `Take Profit Hit at ${currentPrice} (TP was ${trade.takeProfit})`;
        (trade as any).closeReasonCode = 'TAKE_PROFIT';
      }
    }

    // Auto-Learning specific closure checks
    if ((trade as any).isAutoLearning && !shouldClose) {
      if (pnlNow >= 150) {
        shouldClose = true;
        reason = `Auto-Learning: Сделка достигла максимальной прибыли (${pnlNow.toFixed(1)}%) и закрыта для анализа.`;
      } else if (pnlNow <= -150) {
        shouldClose = true;
        reason = `Auto-Learning: Сделка показала предельный убыток (${pnlNow.toFixed(1)}%) и закрыта для анализа ошибки.`;
      }
    }

    // Emergency Hard Stop
    const allDcaExecuted = trade.gridOrders && trade.gridOrders.length > 0 && trade.gridOrders.every((grid: any) => grid.executed);
    if (allDcaExecuted && pnlNow <= -35.0 && !shouldClose) {
      shouldClose = true;
      reason = `Emergency Hard Stop: Превышен критический лимит убытка (-35%) после полной отработки сетки усреднения! Позиция принудительно закрыта.`;
      if (trade.isReal) {
        (trade as any).pendingCloseTelegramKind = 'EMERGENCY_HARD_STOP';
      }
    }

    // Scalping Time-Stop Safeguard: Auto-close stagnant positions honoring exitPolicyConfig settings
    const tradeCreatedTime = trade.openTime || (trade as any).createdAt || Date.now();
    const tradeAgeHours = (Date.now() - tradeCreatedTime) / (3600 * 1000);
    const configuredStagnationHours = exitPolicyConfig.timeoutStagnationHours ?? 8.0;
    const maxStagnationPnlPct = exitPolicyConfig.maxStagnationPnlPct ?? 0.5;
    if (exitPolicyConfig.enableStagnationTimeout !== false && tradeAgeHours >= configuredStagnationHours && pnlNow <= maxStagnationPnlPct && !shouldClose) {
      shouldClose = true;
      reason = `Тайм-стоп скальпинга: позиция в боковике ${tradeAgeHours.toFixed(1)}ч (PnL: ${pnlNow > 0 ? '+' : ''}${pnlNow.toFixed(2)}%). Закрытие для высвобождения торгового слота.`;
      (trade as any).closeReasonCode = 'TIMEOUT_SAFETY';
    }

    // Auto-Average logic (Grid DCA) with Strict Stop-Loss, Cooldown, Margin Cap, and Settings Guards
    const isDcaAllowed = (globalSettings as any)?.isDcaEnabled !== false && ((globalSettings as any)?.dcaMultiplierFactor ?? 1.0) > 0;
    let isPriceInSlZone = false;
    if (trade.stopLoss && trade.stopLoss > 0) {
      if (trade.side === 'SHORT' && currentPrice >= trade.stopLoss * 0.995) {
        isPriceInSlZone = true;
      } else if (trade.side === 'LONG' && currentPrice <= trade.stopLoss * 1.005) {
        isPriceInSlZone = true;
      }
    }

    if (!shouldClose && isDcaAllowed && !isPriceInSlZone && trade.gridOrders && trade.gridOrders.length > 0) {
      const lastActionTime = (trade as any).lastGridTime || 0;
      const cooldownElapsed = lastActionTime === 0 ? true : (Date.now() - lastActionTime) >= 120000;

      if (cooldownElapsed) {
        // Execute strictly AT MOST ONE grid order per watchdog cycle to eliminate multi-order race conditions
        const nextGrid = trade.gridOrders.find((grid: any) => !grid.executed);
        if (nextGrid) {
          const hit = trade.side === 'SHORT' ? currentPrice >= nextGrid.price : currentPrice <= nextGrid.price;
          if (hit) {
            const initialAmount = (trade as any).initialAmount || (trade.history && trade.history[0]?.amount) || trade.amount;
            const maxAllowedAmount = Number((initialAmount * 1.5).toFixed(2));

            if (trade.amount >= maxAllowedAmount) {
              console.log(`[DCA MARGIN CAP] Averaging blocked for ${trade.symbol}: amount $${trade.amount} reached 1.5x cap ($${maxAllowedAmount})`);
              nextGrid.executed = true;
            } else {
              let orderAmount = nextGrid.amount;
              if (trade.amount + orderAmount > maxAllowedAmount) {
                orderAmount = Number((maxAllowedAmount - trade.amount).toFixed(2));
              }

              if (orderAmount < 1.0) {
                console.log(`[DCA MARGIN CAP] Averaging skipped for ${trade.symbol}: remaining margin room < 1.0 USDT`);
                nextGrid.executed = true;
              } else {
                const cleanSym = cleanSymbol(trade.symbol);
                const ohlcvInds = globalTrueOhlcv[cleanSym];
                let isRocketPump = false;

                if (trade.side === 'SHORT' && ohlcvInds) {
                  const rsiExtreme = ohlcvInds.rsi1m >= 88 || ohlcvInds.rsi15m >= 82;
                  const volumeSurge = ohlcvInds.volumeSpike >= 4.0;
                  let fastPriceRun = false;
                  const candles = ohlcvInds.candles1m;
                  if (candles && candles.length >= 3) {
                    const recentCandles = candles.slice(-3);
                    const openPrice = recentCandles[0].open;
                    const currentClose = recentCandles[recentCandles.length - 1].close;
                    const runPct = ((currentClose - openPrice) / openPrice) * 100;
                    if (runPct >= 2.2) fastPriceRun = true;
                  }
                  if (rsiExtreme && (volumeSurge || fastPriceRun)) {
                    isRocketPump = true;
                    console.log(`[SMART DCA PAUSE] Pausing short averaging for ${trade.symbol}. Parabolic rally detected: RSI 1m: ${ohlcvInds.rsi1m}, Surge: ${volumeSurge}, 120s run: ${fastPriceRun}`);
                  }
                }

                if (!isRocketPump) {
                  let dcaPrice = nextGrid.price;
                  let executedSuccessfully = true;
                  const isVirtualDca = !(trade as any).isAutoLearning && !trade.isReal;

                  if (isVirtualDca && deps.getVirtualBalance() < orderAmount) {
                    console.log(`[WATCHDOG VIRTUAL DCA SKIPPED] Insufficient balance (${deps.getVirtualBalance().toFixed(2)} < ${orderAmount.toFixed(2)}) for ${trade.symbol}`);
                    executedSuccessfully = false;
                  } else if (trade.isReal) {
                    const realGuardEnabled = (globalSettings as any)?.realRiskGuardEnabled !== false;
                    let maxNotionalForGrid: number | undefined;
                    if (realGuardEnabled) {
                      if (!deps.canOpenRealEntry || !deps.sizeAndApproveRealTrade) {
                        console.log(`[WATCHDOG REAL DCA BLOCKED] RealRiskGuard not wired for ${trade.symbol}`);
                        try { incFunnel('real_risk', 'real_guard_dca_unwired', trade.symbol); } catch {}
                        executedSuccessfully = false;
                      } else {
                        const gate = deps.canOpenRealEntry();
                        if (!gate.allowed) {
                          console.log(`[WATCHDOG REAL DCA BLOCKED] Guard locked/stale (${gate.reason}) for ${trade.symbol}`);
                          try { incFunnel('real_risk', gate.reason || 'real_guard_locked', trade.symbol); } catch {}
                          executedSuccessfully = false;
                        } else {
                          const entryP = Number(trade.entryPrice || currentPrice || 0);
                          const slP = Number(trade.stopLoss || 0);
                          const slFrac = (entryP > 0 && slP > 0) ? Math.abs(slP - entryP) / entryP : 0.03;
                          const openRealNow = virtualTrades.filter(hasOpenOrUnresolvedRealExposure);
                          const sizing = deps.sizeAndApproveRealTrade({
                            marginUsd: orderAmount,
                            leverage: Math.max(1, Number(trade.leverage || 1)),
                            slDistFrac: slFrac,
                            openRealTrades: openRealNow
                          });
                          const existingRisk = computeTradeRiskUsd(trade);
                          const perTradeCap = sizing.perTradeRiskBudgetUsd ?? Infinity;
                          const riskPerDollar = Math.max(0.002, slFrac + 0.002);
                          const remainingSingleTradeRisk = Math.max(0, perTradeCap - existingRisk);
                          const maxNotionalBySingleTrade = remainingSingleTradeRisk / riskPerDollar;
                          const effectiveMaxNotional = Math.min(sizing.cappedNotionalUsd, maxNotionalBySingleTrade);
                          const effectiveMargin = Number((effectiveMaxNotional / Math.max(1, Number(trade.leverage || 1))).toFixed(2));
                          if (!sizing.approved || effectiveMaxNotional < 5.0 || effectiveMargin < 1.0) {
                            console.log(`[WATCHDOG REAL DCA BLOCKED] Risk cap exceeded for ${trade.symbol}: ${sizing.reason || 'per_trade_risk_cap'}`);
                            try { incFunnel('real_risk', sizing.reason || 'real_guard_dca_risk_cap', trade.symbol); } catch {}
                            executedSuccessfully = false;
                          } else {
                            orderAmount = Math.min(orderAmount, effectiveMargin);
                            maxNotionalForGrid = effectiveMaxNotional;
                          }
                        }
                      }
                    }

                    if (executedSuccessfully) {
                      try {
                        console.log(`[WATCHDOG REAL DCA] Triggering grid average on exchange for ${trade.symbol}...`);
                        const res = await deps.executeRealOpenOnExchange(
                          trade.symbol,
                          trade.side,
                          orderAmount,
                          trade.leverage,
                          undefined,
                          undefined,
                          maxNotionalForGrid !== undefined ? { maxNotionalUsd: maxNotionalForGrid } : undefined
                        );
                        if (res && res.success && res.entryPrice) {
                          dcaPrice = res.entryPrice;
                          console.log(`[WATCHDOG REAL DCA RESULT] Average executed at $${dcaPrice}`);
                        } else {
                          console.log(`[WATCHDOG REAL DCA FAILED] Exchange failed to execute grid order:`, res?.error);
                          if (res?.reason === 'real_guard_exchange_min_exceeds_cap') {
                            try { incFunnel('real_risk', 'real_guard_exchange_min_exceeds_cap', trade.symbol); } catch {}
                          }
                          executedSuccessfully = false;
                        }
                      } catch (e: any) {
                        console.log(`[WATCHDOG REAL DCA ERROR] Failed to execute DCA for ${trade.symbol}:`, e.message || e);
                        executedSuccessfully = false;
                      }
                    }
                  }

                  if (executedSuccessfully) {
                    nextGrid.executed = true;
                    (trade as any).lastGridTime = Date.now();

                    const oldEntry = trade.entryPrice;
                    const oldAmount = trade.amount;
                    const newAmount = Number((oldAmount + orderAmount).toFixed(2));
                    const totalCoins = (oldAmount / oldEntry) + (orderAmount / dcaPrice);
                    const newEntry = totalCoins > 0 ? (newAmount / totalCoins) : oldEntry;
                    const newMargin = Number(((trade.margin ?? oldAmount) + orderAmount).toFixed(2));

                    trade.entryPrice = formatPricePrecision(newEntry);
                    trade.amount = newAmount;
                    trade.margin = newMargin;
                    (trade as any).initialAmount = initialAmount;
                    if (!(trade as any).initialMargin) (trade as any).initialMargin = initialAmount;
                    (trade as any).dcaAveraged = true;
                    (trade as any).dcaBreakEvenPrice = trade.entryPrice;

                    if (trade.takeProfit) {
                      const tpRatio = trade.takeProfit / oldEntry;
                      trade.takeProfit = formatPricePrecision(trade.entryPrice * tpRatio);
                    }

                    if (trade.tpStages) {
                      trade.tpStages.forEach((stage: any) => {
                        if (stage.targetPrice) {
                          const stageRatio = stage.targetPrice / oldEntry;
                          stage.targetPrice = formatPricePrecision(trade.entryPrice * stageRatio);
                        }
                      });
                    }

                    if (trade.stopLoss) {
                      const slRatio = trade.stopLoss / oldEntry;
                      const ratioSl = formatPricePrecision(trade.entryPrice * slRatio);
                      // Protect Stop Loss: never widen into deeper loss on DCA
                      trade.stopLoss = trade.side === 'LONG'
                        ? Math.max(trade.stopLoss, ratioSl)
                        : Math.min(trade.stopLoss, ratioSl);
                    }

                    if (!trade.history) trade.history = [];
                    const dcaHistoryEntry = { time: Date.now(), type: 'AVERAGE', price: dcaPrice, amount: orderAmount, margin: orderAmount };
                    trade.history.push(dcaHistoryEntry);

                    if (isVirtualDca) {
                      if (deps.commitPaperDcaTx) {
                        const tx = await deps.commitPaperDcaTx({
                          tradeId: trade.id,
                          dcaAmount: orderAmount,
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
                            gridOrders: trade.gridOrders,
                            dcaAveraged: true,
                            dcaBreakEvenPrice: trade.dcaBreakEvenPrice,
                            lastGridTime: trade.lastGridTime
                          }
                        });
                        if (tx && tx.success) {
                          deps.setVirtualBalance(tx.newBalance);
                        } else {
                          deps.setVirtualBalance(Number((deps.getVirtualBalance() - orderAmount).toFixed(2)));
                          deps.saveBalanceDB();
                        }
                      } else {
                        deps.setVirtualBalance(Number((deps.getVirtualBalance() - orderAmount).toFixed(2)));
                        deps.saveBalanceDB();
                      }
                    }

                    if (trade.isReal) {
                      trade.isExchangeSlTpSynced = false;
                      trade.needsSlTpSync = true;
                      setTimeout(() => {
                        deps.setRealTradeSlTpOnExchange(trade.symbol, trade.side, trade.stopLoss, trade.takeProfit)
                          .then(success => {
                            if (success) {
                              trade.isExchangeSlTpSynced = true;
                              trade.needsSlTpSync = false;
                              deps.saveTradeDB(trade, true);
                            }
                          })
                          .catch(err => {
                            console.log('[WATCHDOG DCA SL/TP RE-SYNC ERR]:', err.message);
                          });
                      }, 5000);
                    }

                    deps.saveTradeDB(trade, true);
                    hasChanges = true;

                    if (trade.isReal) {
                      deps.sendTelegramMessage(`🤖 <b>Watchdog: Executed Grid DCA</b>\n\nSymbol: ${trade.symbol}\nPrice: $${formatPriceStr(dcaPrice)}\nNew Entry: $${formatPriceStr(trade.entryPrice)}\nNew TP: $${formatPriceStr(trade.takeProfit)}`);
                    }
                  }
                }
              }
            }
          }
        }
      }
    } else if (isPriceInSlZone && trade.gridOrders && trade.gridOrders.some((g: any) => !g.executed)) {
      console.log(`[WATCHDOG DCA GUARD] Averaging blocked for ${trade.symbol}: price $${currentPrice} is inside or within 0.5% of Stop Loss ($${trade.stopLoss})`);
    }

    // Position Closure handling
    if (shouldClose) {
      if (trade.isReal && hasUnresolvedCloseState(trade)) {
        trade.isClosing = false;
        continue;
      }

      trade.isClosing = true;
      let finalClosePrice = currentPrice;

      // A4 (3). If closed by gap replay on virtual trade, use replay execution price and event time
      if (!trade.isReal && gapOutcome && gapOutcome.terminal) {
        finalClosePrice = gapOutcome.terminal.executionPrice;
      }

      if (trade.isReal) {
        const closeAttemptId = `fclose_${trade.id}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const prevTradeCloseAttemptId = trade.closeAttemptId;
        const prevTradeCloseKind = trade.closeKind;
        const prevTradeCloseRequestedAt = trade.closeRequestedAt;

        let realCloseConfirmed = false;
        try {
          trade.closeAttemptId = closeAttemptId;
          trade.closeState = 'PENDING';
          trade.closeKind = 'FULL';
          trade.closeRequestedAt = Date.now();
          trade.closeNeedsReconciliation = false;

          try {
            await deps.saveTradeDB(trade, true);
          } catch (saveErr: any) {
            trade.status = 'OPEN';
            trade.closeState = 'NOT_EXECUTED';
            trade.closeNeedsReconciliation = false;
            trade.closeReason = 'DURABLE_CLOSE_INTENT_SAVE_FAILED';
            trade.closeError = sanitizeCloseError(saveErr) || 'DURABLE_CLOSE_INTENT_SAVE_FAILED';
            trade.closeAttemptId = prevTradeCloseAttemptId;
            trade.closeKind = prevTradeCloseKind;
            trade.closeRequestedAt = prevTradeCloseRequestedAt;
            continue;
          }

          let res: any;
          let closeThrownErr: any = null;
          try {
            console.log(`[WATCHDOG REAL CLOSE] Requesting closure on exchange for ${trade.symbol}...`);
            res = await deps.executeRealCloseOnExchange(trade.symbol, trade.side, {
              closeAttemptId,
              correlationId: trade.correlationId
            });
          } catch (e: any) {
            closeThrownErr = e;
            console.log(`[WATCHDOG REAL CLOSE ERROR] Failed to close ${trade.symbol}:`, e?.message || e);
          }

          const closeOrderId = res ? normalizeOrderId(res.orderId) : undefined;
          const fullValidation = closeThrownErr
            ? { ok: false as const, reason: ORDER_OUTCOME_UNKNOWN }
            : validateConfirmedFullCloseResult(res);

          if (!fullValidation.ok) {
            if (!closeThrownErr && res && res.executionState === 'NOT_EXECUTED' && res.needsReconciliation === false) {
              trade.status = 'OPEN';
              trade.closeState = 'NOT_EXECUTED';
              trade.closeNeedsReconciliation = false;
              trade.closeReason = res.reason || 'CLOSE_NOT_EXECUTED';
              trade.closeError = sanitizeCloseError(res.error);
            } else {
              const isMalformed = !closeThrownErr && res?.success === true;
              const failReason = res?.reason || (isMalformed ? 'MALFORMED_CLOSE_CONFIRMATION' : ORDER_OUTCOME_UNKNOWN);
              const failErr = sanitizeCloseError(closeThrownErr || res?.error) || failReason;

              trade.status = 'OPEN';
              trade.closeState = 'OPEN_UNKNOWN';
              trade.needsReconciliation = true;
              trade.closeNeedsReconciliation = true;
              if (closeOrderId) trade.closeOrderId = closeOrderId;
              trade.closeReason = failReason;
              trade.closeError = failErr;
              if (typeof res?.requestedContracts === 'number' && Number.isFinite(res.requestedContracts)) {
                trade.requestedContracts = res.requestedContracts;
              }
              if (typeof res?.filledContracts === 'number' && Number.isFinite(res.filledContracts) && res.filledContracts > 0) {
                trade.filledContracts = res.filledContracts;
              }
              if (typeof res?.remainingContracts === 'number' && Number.isFinite(res.remainingContracts)) {
                trade.remainingContracts = res.remainingContracts;
              }
              if (res?.warning) trade.closeWarning = sanitizeCloseError(res.warning);
            }

            try {
              await deps.saveTradeDB(trade, true);
            } catch {}
            hasChanges = true;
            continue;
          }

          realCloseConfirmed = true;
          finalClosePrice = fullValidation.closePrice;
          trade.closePriceSource = 'ACTUAL_FILL';
          trade.closeState = 'CONFIRMED_FULL_CLOSE';
          trade.closeOrderId = fullValidation.orderId;
          trade.closeConfirmedAt = Date.now();
          trade.closeNeedsReconciliation = false;
          trade.needsReconciliation = false;
          trade.filledContracts = fullValidation.filledContracts;
          trade.remainingContracts = 0;
          const closeExecution = sanitizeActualExecutionEvidence(res.closeExecution);
          if (closeExecution?.orderId === fullValidation.orderId) trade.closeExecution = closeExecution;
          if (typeof res.requestedContracts === 'number' && Number.isFinite(res.requestedContracts)) {
            trade.requestedContracts = res.requestedContracts;
          }
          if (res.warning) trade.closeWarning = sanitizeCloseError(res.warning);
          console.log(`[WATCHDOG REAL CLOSE RESULT] Exchange completed successfully. Fill Price: $${finalClosePrice} vs feed: $${currentPrice}`);
        } finally {
          if (!realCloseConfirmed) {
            trade.isClosing = false;
          }
        }
      }

      if (!trade.isReal) {
        if (!finalClosePrice || finalClosePrice <= 0) {
          finalClosePrice = trade.entryPrice;
          trade.closePriceSource = 'ENTRY_FALLBACK';
          trade.closeReasonCode = 'STALE_UNPRICED';
        } else if (finalClosePrice === trade.entryPrice && staleSeen) {
          trade.closePriceSource = 'ENTRY_FALLBACK';
          trade.closeReasonCode = 'STALE_UNPRICED';
        }
      }

      trade.status = 'CLOSED';
      trade.isClosing = false;
      if (!trade.isReal && gapOutcome && gapOutcome.terminal) {
        trade.closeTime = gapOutcome.terminal.eventTime;
        trade.closeDetectedAt = Date.now();
      } else {
        trade.closeTime = Date.now();
      }
      trade.closePrice = finalClosePrice;
      trade.closeReason = reason;
      trade.notes = reason;

      if (!trade.history) trade.history = [];
      const hadPriorCreditedPartials = trade.history.some((h: any) => h.type === 'CLOSE' && h.creditedOnPartial);
      const costModel = getCostModel(globalSettings);
      const takerCostModel = getShadowTakerCostModel(costModel);
      const finalSliceRes = getUnifiedTradeClosePnl(trade.side, trade.entryPrice, finalClosePrice, trade.amount, trade.leverage, costModel);
      const finalEventPnl = trade.isReal
        ? createActualOrEstimatedCloseEventPnl({
            side: trade.side,
            entryPrice: trade.entryPrice,
            closePrice: finalClosePrice,
            closedAmount: trade.amount,
            leverage: trade.leverage,
            closedContracts: trade.filledContracts,
            entryExecution: trade.entryExecution,
            closeExecution: trade.closeExecution,
            estimate: () => finalSliceRes
          })
        : { realizedPnlUsd: finalSliceRes.pnlUsd };

      trade.history.push({ time: Date.now(), type: 'CLOSE', price: finalClosePrice, amount: trade.amount, ...finalEventPnl });

      let totalPnlUsd = 0;
      let totalGrossPnlUsd = 0;
      let totalFeeUsd = 0;
      let totalSlippageUsd = 0;
      let totalTakerPnlUsd = 0;
      let initialTradeAmount = trade.initialAmount || trade.amount;
      if (!trade.initialAmount) {
        trade.initialAmount = initialTradeAmount;
      }

      if (trade.isReal) {
        aggregateRealTradeClosePnl(trade, h =>
          getUnifiedTradeClosePnl(trade.side, trade.entryPrice, h.price, h.amount, trade.leverage, costModel)
        );
        totalPnlUsd = trade.pnl;
        totalGrossPnlUsd = trade.grossPnlUsd;
        totalFeeUsd = trade.feeUsd;
        totalSlippageUsd = trade.slippageUsd;
      }
      trade.history.forEach((h: any) => {
        if (h.type === 'CLOSE') {
          if (!trade.isReal) {
            const res = getUnifiedTradeClosePnl(trade.side, trade.entryPrice, h.price, h.amount, trade.leverage, costModel);
            totalPnlUsd += res.pnlUsd;
            totalGrossPnlUsd += (res.grossPnlUsd ?? 0);
            totalFeeUsd += (res.feeUsd ?? 0);
            totalSlippageUsd += (res.slippageUsd ?? 0);
          }
          const takerRes = getUnifiedTradeClosePnl(trade.side, trade.entryPrice, h.price, h.amount, trade.leverage, takerCostModel);
          totalTakerPnlUsd += takerRes.pnlUsd;
        }
      });

      const totalPnlPercent = initialTradeAmount > 0 ? (totalPnlUsd / initialTradeAmount) * 100 : 0;
      const totalTakerPnlPercent = initialTradeAmount > 0 ? (totalTakerPnlUsd / initialTradeAmount) * 100 : 0;

      trade.pnl = totalPnlUsd;
      trade.pnlPercent = totalPnlPercent;
      trade.grossPnlUsd = totalGrossPnlUsd;
      trade.feeUsd = totalFeeUsd;
      trade.slippageUsd = totalSlippageUsd;
      trade.costModelVersion = costModel.version || 2;
      trade.netPnlTakerFee = Number(totalTakerPnlPercent.toFixed(4));
      trade.netPnlTakerFeeUsd = Number(totalTakerPnlUsd.toFixed(6));
      (trade as any).outcome = totalPnlPercent > 0 ? 1 : 0;

      if (!(trade as any).isAutoLearning && !trade.isReal) {
        const remainingMargin = Number(((trade as any).margin ?? trade.amount ?? 0).toFixed(2));
        const pnlToCredit = hadPriorCreditedPartials ? finalSliceRes.pnlUsd : totalPnlUsd;
        if (deps.commitPaperCloseTx) {
          const tx = await deps.commitPaperCloseTx({
            tradeId: trade.id,
            closeEventId: `WD_CLOSE_${trade.id}`,
            correlationId: trade.correlationId,
            closeRatio: 1.0,
            pnl: pnlToCredit,
            isFullClose: true,
            tradeUpdates: {
              status: 'CLOSED',
              closeTime: trade.closeTime,
              closePrice: trade.closePrice,
              pnl: trade.pnl,
              pnlPercent: trade.pnlPercent,
              closeReason: trade.closeReason,
              notes: trade.notes,
              history: trade.history
            },
            historyEntry: trade
          });
          if (tx && tx.success) {
            deps.setVirtualBalance(tx.newBalance);
          } else {
            const newBal = Number((deps.getVirtualBalance() + remainingMargin + pnlToCredit).toFixed(2));
            deps.setVirtualBalance(newBal);
            deps.saveBalanceDB();
          }
        } else {
          const newBal = Number((deps.getVirtualBalance() + remainingMargin + pnlToCredit).toFixed(2));
          deps.setVirtualBalance(newBal);
          deps.saveBalanceDB();
        }
      }

      // A single closed trade is an observation, not statistical evidence for mutating
      // executable rules. Versioned candidates are produced only by the PAPER OOS journal.
      const perTradeRuleLearning = (globalSettings as any).perTradeRuleLearning === true;
      if (perTradeRuleLearning && !trade.gapAffected) {
        (trade as any).learningDisposition = 'OBSERVATION_ONLY_NO_SINGLE_TRADE_RULE_ACTIVATION';
      }

      console.log(`[Watchdog] Closing trade ${trade.symbol} at ${currentPrice} reason: ${reason}`);

      // Автоматическое обновление блэклиста паттернов на основе актуальных результатов
      try {
        updatePatternBlacklistFromStats(virtualTrades as any);
      } catch (err: any) {
        console.warn('[WATCHDOG BLACKLIST REFRESH ERROR]', err?.message || err);
      }

      // Background AI Evaluation (Fully skipped if trade was affected by downtime gap to save quota and prevent corrupt learning)
      if (!trade.gapAffected) {
        (async () => {
        try {
          const features = (trade as any).features || [];
          const entryRsi = (features[1] !== undefined) ? (features[1] + 50).toFixed(1) : 'неизвестно';
          const volumeSpike = (features[5] !== undefined) ? (features[5] === 1 ? 'Да' : 'Нет') : 'неизвестно';
          const ema50Dist = (features[3] !== undefined) ? features[3].toFixed(2) : 'неизвестно';
          const ema200Dist = (features[4] !== undefined) ? features[4].toFixed(2) : 'неизвестно';
          const obImbalance = (features[6] !== undefined) ? (features[6] * 100).toFixed(1) : 'неизвестно';
          const breakout48h = (features[0] !== undefined) ? (features[0] === 1 ? 'Да' : 'Нет') : 'неизвестно';

          const evalPrompt = `Проанализируй закрытую фьючерсную сделку и сформулируй наблюдение для последующей статистической проверки.
Это единичное наблюдение, а не подтверждённое правило; оно не будет автоматически применяться к торговле.
Информация о сделке:
Монета: ${trade.symbol}
Направление: ${trade.side}
Вход (цена): ${trade.entryPrice}
Выход (цена): ${trade.closePrice}
PnL %: ${trade.pnlPercent?.toFixed(2)}% (${trade.pnl?.toFixed(2)} USDT)
Причина закрытия: ${trade.notes}

Показатели на момент входа в сделку:
1. RSI (15м): ${entryRsi}
2. Аномальный всплеск объема (Volume Spike): ${volumeSpike}
3. Пробой 48-часового максимума/минимума: ${breakout48h}
4. Расстояние от EMA50 (%): ${ema50Dist}%
5. Расстояние от EMA200 (%): ${ema200Dist}%
6. Дисбаланс стакана (Order Book Imbalance %): ${obImbalance}%
Глобальный пульс рынка (направление): ${globalMarketPulse.sentiment} (Bias score: ${globalMarketPulse.bias})

Если PnL отрицательный, сформулируй гипотезу для проверки на будущей выборке. Если PnL положительный, выдели наблюдаемые факторы без утверждения о статистической эффективности.

Ответь СТРОГО в формате JSON:
{
  "evaluation": "Короткий профессиональный технический анализ причин исхода сделки (на русском)",
  "learnedRule": "Неприменяемая автоматически гипотеза для дальнейшей проверки (на русском, до 150 символов)"
}`;
          const aiResp = await deps.runAiGeneration({
            priority: 2,
            model: DEFAULT_AI_MODEL,
            contents: [{ role: 'user', parts: [{ text: evalPrompt }] }],
            config: { responseMimeType: "application/json" }
          });
          if (aiResp.text) {
            const resBody = safeJsonParse(aiResp.text, {});
            trade.aiEvaluation = resBody.evaluation;
            trade.learnedRule = resBody.learnedRule;
            (trade as any).aiEvaluationSource = (aiResp as any)?.isFallback
              ? 'STATIC_AI_GATEWAY_FALLBACK'
              : 'GEMINI';
            (trade as any).aiEvaluationIsFallback = (aiResp as any)?.isFallback === true;
            (trade as any).learningDisposition = 'OBSERVATION_ONLY_NO_SINGLE_TRADE_RULE_ACTIVATION';

            deps.saveTradeDB(trade);
            deps.emitSignalsUpdated();
          }
        } catch (err: any) {
          const isQuota = err?.message?.includes("429") || err?.message?.includes("quota") || err?.message?.includes("Too Many");
          if (!isQuota) {
            console.warn("[Watchdog AI Eval] Error:", err?.message || err);
          }

          // Deterministic fallback records an explicitly labelled observation only.
          // It never creates an executable rule or invents single-trade statistics.
          try {
            const isLoss = (trade.pnlPercent || 0) < 0;
            const advice = isLoss
              ? (trade.side === 'LONG'
                ? 'Избегать входов в LONG без подтвержденного разворота и при затухании объема.'
                : 'Избегать входов в SHORT при экстремальном импульсе против позиции и затухании объема.')
              : `Успешное исполнение ${trade.side} по тренду с подтверждением объема.`;

            trade.aiEvaluation = trade.aiEvaluation || advice;
            trade.learnedRule = trade.learnedRule || advice;
            (trade as any).aiEvaluationSource = 'DETERMINISTIC_RULE_BASED_FALLBACK';
            (trade as any).aiEvaluationIsFallback = true;
            (trade as any).learningDisposition = 'OBSERVATION_ONLY_NO_SINGLE_TRADE_RULE_ACTIVATION';
            deps.saveTradeDB(trade);
            deps.emitSignalsUpdated();
          } catch (fallbackErr) {
            // graceful
          }
        }
      })();
      }

      deps.saveBalanceDB();
      deps.saveTradeDB(trade);

      // Trigger debounced recomputation of aggregated learning cells
      try {
        scheduleLearningCellsRecompute(
          deps.getVirtualTrades,
          deps.getGlobalSettings
        );
      } catch (cellRecomputeErr) {
        // non-blocking
      }

      // Trigger debounced retraining check of Quant Model V2 (after every 25 new clean trades)
      try {
        scheduleModelV2RetrainIfNeeded(
          deps.getVirtualTrades
        );
      } catch (quantRetrainErr) {
        // non-blocking
      }

      const alertKind = (trade as any).pendingCloseTelegramKind;
      delete (trade as any).pendingCloseTelegramKind;
      const notificationMode = trade.isReal ? 'REAL' : 'PAPER';
      if (alertKind === 'PTTP') {
        deps.sendTelegramMessage?.(`🏆 <b>PTTP: Профессиональная фиксация прибыли (${notificationMode})!</b>\n\nМонета: <b>${trade.symbol.replace(/[\/:]/g, '')}</b>\nНаправление: <b>${trade.side}</b>\nДвижение цены: <b>+${unleveragedPnlNow.toFixed(2)}%</b> (чистый профит без плеча)\nЗафиксировано прибыли по позиции: <b>+${(trade.pnlPercent ?? pnlNow).toFixed(2)}%</b> (с плечом)\nПиковое движение: +${maxUnleveragedReached.toFixed(2)}%\n\n<i>Агент зафиксировал прибыль, защитив доход от разворота рынка!</i>`);
      } else if (alertKind === 'EMERGENCY_HARD_STOP') {
        deps.sendTelegramMessage?.(`💥 <b>Emergency Hard Stop (Аварийный Стоп, ${notificationMode})!</b>\n\nМонета: <b>${trade.symbol.replace(/[\/:]/g, '')}</b>\nНаправление: <b>${trade.side}</b>\nИтоговый PnL: <b>${(trade.pnlPercent ?? pnlNow).toFixed(2)}%</b>\n\n<i>Позиция закрыта аварийной системой защиты рисков для предотвращения ликвидации счета!</i>`);
      } else {
        deps.sendTelegramMessage?.(`🛡️ <b>Watchdog (${notificationMode}): ${reason}</b>\n\nSymbol: ${trade.symbol}\nPnL: ${(trade.pnl ?? 0) > 0 ? '+' : ''}${(trade.pnl ?? 0).toFixed(2)} USDT (${(trade.pnlPercent ?? 0).toFixed(2)}%)`);
      }
      hasChanges = true;
    }
  }

  if (hasChanges) {
    deps.emitSignalsUpdated();
  }
}
