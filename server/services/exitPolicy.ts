import type { CloseReasonCode } from './tradeSchema.ts';
import type { CostModel } from './costModel.ts';
import { formatPricePrecision, formatPriceStr } from '../utils/pricePrecision.ts';

export const EXIT_LOGIC_VERSION = 2;

/**
 * Evidence may require a newer exit cohort, but it can never be weakened below
 * the logic version used by the current production exit engine. Legacy null,
 * empty and malformed settings therefore resolve to the current version.
 */
export function resolveRequiredExitLogicVersion(settings: any = {}): number {
  const raw = settings?.evidenceRequiredExitLogicVersion;
  const requested = typeof raw === 'number' && Number.isFinite(raw) && raw >= 1
    ? Math.floor(raw)
    : EXIT_LOGIC_VERSION;
  return Math.max(EXIT_LOGIC_VERSION, requested);
}

export type ExitActionKind = 'HOLD' | 'MOVE_STOP' | 'PARTIAL_CLOSE' | 'FULL_CLOSE' | 'EMERGENCY_FULL_CLOSE';
export type ExitDecisionKind = ExitActionKind;

export interface ExitTradeSnapshot {
  id: string;
  symbol: string;
  side: 'LONG' | 'SHORT';
  entryPrice: number;
  currentPrice?: number;
  highestPrice?: number;
  lowestPrice?: number;
  amount: number;
  leverage: number;
  stopLoss?: number;
  takeProfit?: number;
  tpStages?: Array<{ targetPrice?: number; targetPnlPct?: number; closeRatio: number; executed?: boolean }>;
  pnl?: number;
  pnlPercent?: number;
  createdAt: number;
  isManual?: boolean;
  manualCloseRequested?: boolean;
  partialTpStepsDone?: number[];
}

export interface ExitMarketSnapshot {
  currentPrice: number;
  bid: number;
  ask: number;
  vwap?: number;
  sar?: number;
  fundingFeeUsdt?: number;
  estimatedFeePct?: number; // e.g. 0.0006 = 0.06%
  estimatedSlippagePct?: number; // e.g. 0.0004 = 0.04%
  currentTime?: number;
}

export interface ExitPolicySettings {
  enablePttp?: boolean;                 // Default true
  enableTimeLimitExit?: boolean;        // Default true
  minNormalAutoCloseNetPnlPct?: number; // Default 4.0%
  minPttpActivationNetPnlPct?: number;  // Default 4.0%
  minPttpPeakNetPnlPct?: number;        // Default 6.0%
  pttpTrailingDropPct?: number;         // Default 25.0% (i.e. give back 25% of peak profit)
  maxLifetimeHours?: number;            // Default 24 hours
  allowEmergencyMaxLifetime?: boolean;  // Default false; when false, MAX_LIFETIME requires net PnL >= floor or returns HOLD
  timeoutProfitHours?: number;          // Default 12 hours
  minTimeoutProfitNetPnlPct?: number;   // Default 4.0%
  enableMultiTp?: boolean;
  bypassProfitFloorForPrimaryTp?: boolean; // Default false (enforces minNormalAutoCloseNetPnlPct on TP)
  bypassProfitFloorForMultiTp?: boolean; // Default false (enforces minNormalAutoCloseNetPnlPct on Multi-TP)
  multiTpTargets?: Array<{ targetPnlPct?: number; targetPrice?: number; closeRatio: number; executed?: boolean }>; // e.g. [{targetPnlPct: 8, closeRatio: 0.5}]
  trailingStopTriggerPnlPct?: number;   // Default 5.0%
  trailingStopDistancePct?: number;      // Default 1.5%
  enableTrailingStop?: boolean;
  enableStagnationTimeout?: boolean;     // Default false; when true, closes trades that have stalled in flat/loss
  timeoutStagnationHours?: number;       // Default 3.5 hours
  maxStagnationPnlPct?: number;          // Default 1.0% (PnL threshold below which trade is considered stagnant)
  estimatedFeePct?: number;
  estimatedSlippagePct?: number;
  costModel?: CostModel;
}

export interface ExitDecision {
  kind: ExitDecisionKind;
  action?: ExitActionKind; // Direct alias for ergonomic compatibility
  reasonCode: CloseReasonCode;
  reasonText: string;
  newStopLoss?: number;
  closeRatio?: number;
  stageIndex?: number;
  peakNetPnlPct: number;
  currentNetPnlPct: number;
  diagnostics: Record<string, any>;
}

/**
 * Calculates net PnL percent taking leverage, fees, and estimated slippage into account.
 */
export function calculateNetPnlPct(
  trade: ExitTradeSnapshot,
  market: ExitMarketSnapshot,
  settings?: ExitPolicySettings
): { grossPnlPct: number; netPnlPct: number; peakNetPnlPct: number } {
  const entry = trade.entryPrice;
  const current = market.currentPrice;
  const leverage = trade.leverage || 1;

  if (entry <= 0 || current <= 0) {
    return { grossPnlPct: 0, netPnlPct: 0, peakNetPnlPct: 0 };
  }

  let priceChangeRatio = (current - entry) / entry;
  if (trade.side === 'SHORT') {
    priceChangeRatio = (entry - current) / entry;
  }

  const grossPnlPct = priceChangeRatio * leverage * 100;

  const feeRate = market.estimatedFeePct !== undefined
    ? market.estimatedFeePct
    : (settings?.estimatedFeePct ?? (settings?.costModel ? settings.costModel.feeRatePerSide : 0.0006));
  const slippage = market.estimatedSlippagePct !== undefined
    ? market.estimatedSlippagePct
    : (settings?.estimatedSlippagePct ?? (settings?.costModel ? settings.costModel.slippageRoundTrip : 0.0004));

  const totalFeePct = (feeRate * 2 + slippage) * leverage * 100;
  const netPnlPct = grossPnlPct - totalFeePct;

  // Calculate peak net PnL
  let peakPrice = trade.highestPrice || current;
  if (trade.side === 'SHORT') {
    peakPrice = trade.lowestPrice || current;
  }

  let peakPriceChangeRatio = (peakPrice - entry) / entry;
  if (trade.side === 'SHORT') {
    peakPriceChangeRatio = (entry - peakPrice) / entry;
  }
  const peakGrossPnlPct = Math.max(grossPnlPct, peakPriceChangeRatio * leverage * 100);
  const peakNetPnlPct = Math.max(netPnlPct, peakGrossPnlPct - totalFeePct);

  return { grossPnlPct, netPnlPct, peakNetPnlPct };
}

/**
 * Deterministic Exit Policy Evaluator (Canonical Single Source of Truth for Exits)
 */
export function evaluateExitPolicy(
  trade: ExitTradeSnapshot,
  market: ExitMarketSnapshot,
  settings: ExitPolicySettings = {}
): ExitDecision {
  const result = _evaluateExitPolicyInternal(trade, market, settings);
  return {
    ...result,
    action: result.kind
  };
}

function _evaluateExitPolicyInternal(
  trade: ExitTradeSnapshot,
  market: ExitMarketSnapshot,
  settings: ExitPolicySettings = {}
): ExitDecision {
  const currentTime = market.currentTime || Date.now();
  const { grossPnlPct, netPnlPct, peakNetPnlPct } = calculateNetPnlPct(trade, market, settings);

  const minNormalAutoCloseThreshold = settings.minNormalAutoCloseNetPnlPct ?? 4.0;
  const minPttpActivation = settings.minPttpActivationNetPnlPct ?? 12.0;
  const minPttpPeak = settings.minPttpPeakNetPnlPct ?? 18.0;
  const pttpDropPct = settings.pttpTrailingDropPct ?? 35.0; // % drop from peak
  const maxLifetimeMs = (settings.maxLifetimeHours ?? 24) * 3600 * 1000;
  const timeoutProfitMs = (settings.timeoutProfitHours ?? 18) * 3600 * 1000;

  const tradeAgeMs = currentTime - trade.createdAt;

  const diagnostics: Record<string, any> = {
    grossPnlPct: Number(grossPnlPct.toFixed(2)),
    netPnlPct: Number(netPnlPct.toFixed(2)),
    peakNetPnlPct: Number(peakNetPnlPct.toFixed(2)),
    tradeAgeHours: Number((tradeAgeMs / (3600 * 1000)).toFixed(2)),
    minNormalAutoCloseThreshold
  };

  // PRIORITY 1: Manual / User Request
  if (trade.manualCloseRequested || trade.isManual) {
    return {
      kind: 'FULL_CLOSE',
      reasonCode: 'MANUAL',
      reasonText: 'Ручное закрытие по запросу пользователя',
      peakNetPnlPct,
      currentNetPnlPct: netPnlPct,
      diagnostics
    };
  }

  // PRIORITY 2: Validated Hard Stop Loss (SL)
  if (trade.stopLoss && trade.stopLoss > 0) {
    const isSlHit = trade.side === 'LONG'
      ? market.currentPrice <= trade.stopLoss
      : market.currentPrice >= trade.stopLoss;

    if (isSlHit) {
      return {
        kind: 'FULL_CLOSE',
        reasonCode: 'STOP_LOSS',
        reasonText: `Сработал стоп-лосс на уровне $${trade.stopLoss} (PnL: ${netPnlPct.toFixed(2)}%)`,
        peakNetPnlPct,
        currentNetPnlPct: netPnlPct,
        diagnostics
      };
    }
  }

  // PRIORITY 3: Emergency Hard Stop / Liquidation Risk
  if (netPnlPct <= -18.0) {
    return {
      kind: 'EMERGENCY_FULL_CLOSE',
      reasonCode: 'EMERGENCY_HARD_STOP',
      reasonText: `Экстренная защита от ликвидации (PnL: ${netPnlPct.toFixed(2)}% <= -18%)`,
      peakNetPnlPct,
      currentNetPnlPct: netPnlPct,
      diagnostics
    };
  }

  // PRIORITY 4: Primary Take Profit (TP) - Constrained by profit floor
  if (trade.takeProfit && trade.takeProfit > 0) {
    const isTpHit = trade.side === 'LONG'
      ? market.currentPrice >= trade.takeProfit
      : market.currentPrice <= trade.takeProfit;

    if (isTpHit) {
      if (netPnlPct >= minNormalAutoCloseThreshold || settings.bypassProfitFloorForPrimaryTp === true) {
        diagnostics.exitClass = 'PROFIT_TAKING';
        return {
          kind: 'FULL_CLOSE',
          reasonCode: 'TAKE_PROFIT',
          reasonText: `Достигнут целевой тейк-профит $${trade.takeProfit} (PnL: +${netPnlPct.toFixed(2)}%)`,
          peakNetPnlPct,
          currentNetPnlPct: netPnlPct,
          diagnostics
        };
      } else {
        diagnostics.tpBlockedByMinPnlThreshold = true;
      }
    }
  }

  // PRIORITY 4b: Multi-TP Partial Exit
  const effectiveMultiTpStages = trade.tpStages || settings.multiTpTargets;
  if ((settings.enableMultiTp || (trade.tpStages && trade.tpStages.length > 0)) && effectiveMultiTpStages && effectiveMultiTpStages.length > 0) {
    const completed = trade.partialTpStepsDone || [];
    for (let i = 0; i < effectiveMultiTpStages.length; i++) {
      const stage = effectiveMultiTpStages[i];
      if (stage.executed || completed.includes(i)) continue;

      let isStageHit = false;
      if (stage.targetPrice && stage.targetPrice > 0) {
        isStageHit = trade.side === 'SHORT'
          ? market.currentPrice <= stage.targetPrice
          : market.currentPrice >= stage.targetPrice;
      } else if (typeof stage.targetPnlPct === 'number') {
        isStageHit = netPnlPct >= stage.targetPnlPct;
      }

      if (isStageHit) {
        if (netPnlPct >= minNormalAutoCloseThreshold || settings.bypassProfitFloorForMultiTp === true) {
          const rawRatio = stage.closeRatio || 0.5;
          const normRatio = rawRatio > 1 ? rawRatio / 100 : rawRatio;

          // If this is final stage with 100% close ratio, or 4th step
          if ((i === effectiveMultiTpStages.length - 1 && normRatio >= 0.99) || (i === 3 && normRatio >= 0.99)) {
            diagnostics.exitClass = 'PROFIT_TAKING';
            return {
              kind: 'FULL_CLOSE',
              reasonCode: 'TAKE_PROFIT',
              reasonText: `Целевой TP${i + 1} достигнут полностью на отметке $${market.currentPrice} (PnL: +${netPnlPct.toFixed(2)}%)`,
              stageIndex: i,
              peakNetPnlPct,
              currentNetPnlPct: netPnlPct,
              diagnostics: { ...diagnostics, tpStepIndex: i }
            };
          }

          // Calculate lock-in Stop Loss price for previous TP steps
          let lockSlPrice: number | undefined;
          if (i === 0) { // TP1: move to Breakeven (+0.35% in profit direction to cover fees and lock win)
            lockSlPrice = formatPricePrecision(trade.side === 'SHORT'
              ? (trade.entryPrice * 0.9965)
              : (trade.entryPrice * 1.0035));
          } else if (i === 1) { // TP2: lock +1.2% net profit
            lockSlPrice = formatPricePrecision(trade.side === 'SHORT'
              ? (trade.entryPrice * 0.988)
              : (trade.entryPrice * 1.012));
          } else if (i === 2) { // TP3: lock +2.2% net profit
            lockSlPrice = formatPricePrecision(trade.side === 'SHORT'
              ? (trade.entryPrice * 0.978)
              : (trade.entryPrice * 1.022));
          }

          // Only apply newStopLoss if it tightens/improves the existing stop loss
          if (lockSlPrice && trade.stopLoss) {
            const isBetterSl = trade.side === 'SHORT' ? lockSlPrice < trade.stopLoss : lockSlPrice > trade.stopLoss;
            if (!isBetterSl) {
              lockSlPrice = trade.stopLoss;
            }
          }

          diagnostics.exitClass = 'PROFIT_TAKING';
          return {
            kind: 'PARTIAL_CLOSE',
            reasonCode: 'MULTI_TP_PARTIAL',
            reasonText: `Частичный фикс прибыли Multi-TP Step #${i + 1} (${(normRatio * 100).toFixed(0)}%) на отметке $${market.currentPrice}`,
            closeRatio: normRatio,
            stageIndex: i,
            newStopLoss: lockSlPrice,
            peakNetPnlPct,
            currentNetPnlPct: netPnlPct,
            diagnostics: { ...diagnostics, tpStepIndex: i }
          };
        } else {
          diagnostics.multiTpBlockedByMinPnlThreshold = true;
        }
      }
    }
  }

  // PRIORITY 5: Peak-To-Trough Protection (PTTP)
  if (peakNetPnlPct >= minPttpPeak && netPnlPct >= minPttpActivation) {
    const profitGaveBackPct = ((peakNetPnlPct - netPnlPct) / peakNetPnlPct) * 100;
    diagnostics.profitGaveBackPct = Number(profitGaveBackPct.toFixed(2));

    if (profitGaveBackPct >= pttpDropPct) {
      if (netPnlPct >= minNormalAutoCloseThreshold) {
        return {
          kind: 'FULL_CLOSE',
          reasonCode: 'PTTP',
          reasonText: `Защита пиковой прибыли PTTP: сброс ${profitGaveBackPct.toFixed(1)}% от пика +${peakNetPnlPct.toFixed(2)}% (Текущий PnL: +${netPnlPct.toFixed(2)}%)`,
          peakNetPnlPct,
          currentNetPnlPct: netPnlPct,
          diagnostics
        };
      } else {
        diagnostics.pttpBlockedByMinPnlThreshold = true;
      }
    }
  }

  // PRIORITY 6: Time-based Scalping Stagnation Timeout Exit
  const enableStagnation = settings.enableStagnationTimeout ?? false;
  const timeoutStagnationHours = settings.timeoutStagnationHours ?? 8.0;
  const timeoutStagnationMs = timeoutStagnationHours * 3600 * 1000;
  const maxStagnationPnl = settings.maxStagnationPnlPct ?? 0.5;

  if (enableStagnation && tradeAgeMs >= timeoutStagnationMs) {
    // ЛЕГАСИ-ЛОГИКА: ранее требовалось (netPnlPct <= maxStagnationPnl && peakNetPnlPct < 3.5), что блокировало закрытие
    // зависших сделок, если они в первый час имели кратковременный всплеск, но затем часами стагнировали в боковике около нуля.
    // Позиция, удерживаемая в боковике без развития импульса (netPnlPct <= maxStagnationPnl), закрывается по тайм-стопу для освобождения слота.
    if (netPnlPct <= maxStagnationPnl) {
      diagnostics.exitClass = 'STAGNATION_TIMEOUT';
      return {
        kind: 'FULL_CLOSE',
        reasonCode: 'TIMEOUT_SAFETY',
        reasonText: `Тайм-стоп скальпинга: позиция в боковике ${(tradeAgeMs / 3600000).toFixed(1)}ч (PnL: ${netPnlPct > 0 ? '+' : ''}${netPnlPct.toFixed(2)}%). Слот освобожден для новых импульсов.`,
        peakNetPnlPct,
        currentNetPnlPct: netPnlPct,
        diagnostics
      };
    }
  }

  // PRIORITY 7: Protective Trailing Stop Adjustment / Exit
  const enableTrailingStop = settings.enableTrailingStop ?? true;
  const trailingTriggerPnl = settings.trailingStopTriggerPnlPct ?? 14.0;
  const trailingDistancePct = settings.trailingStopDistancePct ?? 3.0;

  if (enableTrailingStop && peakNetPnlPct >= trailingTriggerPnl) {
    const safeLev = Math.max(1, trade.leverage || 1);
    const effectiveTrailRatio = (trailingDistancePct / 100) / safeLev;
    const feeRate = market.estimatedFeePct !== undefined
      ? market.estimatedFeePct
      : (settings?.estimatedFeePct ?? (settings?.costModel ? settings.costModel.feeRatePerSide : 0.0006));
    const slippage = market.estimatedSlippagePct !== undefined
      ? market.estimatedSlippagePct
      : (settings?.estimatedSlippagePct ?? (settings?.costModel ? settings.costModel.slippageRoundTrip : 0.0004));
    const roundTripCostRatio = feeRate * 2 + slippage;

    const rawTrailPrice = trade.side === 'LONG'
      ? (trade.highestPrice || market.currentPrice) * (1 - effectiveTrailRatio)
      : (trade.lowestPrice || market.currentPrice) * (1 + effectiveTrailRatio);

    let calcTrailPrice = rawTrailPrice;
    if (peakNetPnlPct > 0 && trade.entryPrice > 0) {
      const beFloor = trade.side === 'LONG'
        ? trade.entryPrice * (1 + roundTripCostRatio + 0.0002)
        : trade.entryPrice * (1 - roundTripCostRatio - 0.0002);
      calcTrailPrice = trade.side === 'LONG'
        ? Math.max(rawTrailPrice, beFloor)
        : Math.min(rawTrailPrice, beFloor);
    }

    // If current market price breached through the trailing stop level:
    const isTrailBreached = trade.side === 'LONG'
      ? market.currentPrice <= calcTrailPrice
      : market.currentPrice >= calcTrailPrice;

    const formattedTrail = formatPricePrecision(calcTrailPrice);
    const formattedTrailStr = formatPriceStr(formattedTrail);
    if (isTrailBreached) {
      if (netPnlPct >= minNormalAutoCloseThreshold) {
        diagnostics.exitClass = 'TRAILING_STOP_HIT';
        return {
          kind: 'FULL_CLOSE',
          reasonCode: 'TRAILING_STOP',
          reasonText: `Сработал скользящий трейлинг-стоп на отметке $${market.currentPrice} (пик: +${peakNetPnlPct.toFixed(2)}%, трейлинг: $${formattedTrailStr})`,
          peakNetPnlPct,
          currentNetPnlPct: netPnlPct,
          diagnostics
        };
      } else {
        diagnostics.trailingBlockedByMinPnlThreshold = true;
      }
    } else if (!trade.stopLoss || (trade.side === 'LONG' && calcTrailPrice > trade.stopLoss) || (trade.side === 'SHORT' && calcTrailPrice < trade.stopLoss)) {
      // Only move stop loss when calcTrailPrice is strictly on the protective side of currentPrice (!isTrailBreached)
      diagnostics.trailingStopPrice = formattedTrail;
      return {
        kind: 'MOVE_STOP',
        reasonCode: 'TRAILING_STOP',
        reasonText: `Перенос трейлинг стопа на $${formattedTrailStr} при пике +${peakNetPnlPct.toFixed(2)}%`,
        newStopLoss: formattedTrail,
        peakNetPnlPct,
        currentNetPnlPct: netPnlPct,
        diagnostics
      };
    }
  }

  // PRIORITY 8: Lifetime Exits (Timeout Profit & Max Lifetime)

  if (tradeAgeMs >= maxLifetimeMs) {
    if (netPnlPct >= minNormalAutoCloseThreshold) {
      diagnostics.exitClass = 'NORMAL_TIME_EXIT';
      return {
        kind: 'FULL_CLOSE',
        reasonCode: 'MAX_LIFETIME',
        reasonText: `Превышено максимальное время удержания позиции (${(tradeAgeMs / 3600000).toFixed(1)}ч >= ${settings.maxLifetimeHours || 24}ч, PnL: +${netPnlPct.toFixed(2)}%)`,
        peakNetPnlPct,
        currentNetPnlPct: netPnlPct,
        diagnostics
      };
    } else if (settings.allowEmergencyMaxLifetime === true) {
      diagnostics.exitClass = 'LIVENESS_OVERRIDE';
      return {
        kind: 'EMERGENCY_FULL_CLOSE',
        reasonCode: 'EMERGENCY_MAX_LIFETIME',
        reasonText: `Превышено максимальное время удержания позиции (Экстренный сброс: ${(tradeAgeMs / 3600000).toFixed(1)}ч >= ${settings.maxLifetimeHours || 24}ч, PnL: ${netPnlPct.toFixed(2)}%)`,
        peakNetPnlPct,
        currentNetPnlPct: netPnlPct,
        diagnostics
      };
    } else {
      diagnostics.maxLifetimeBlockedByMinPnlThreshold = true;
      return {
        kind: 'HOLD',
        reasonCode: 'UNKNOWN',
        reasonText: `Превышено время удержания (${(tradeAgeMs / 3600000).toFixed(1)}ч), но PnL ${netPnlPct.toFixed(2)}% ниже порога +${minNormalAutoCloseThreshold}%. Удержание позиции (Emergency Max Lifetime отключен).`,
        peakNetPnlPct,
        currentNetPnlPct: netPnlPct,
        diagnostics
      };
    }
  }

  if (tradeAgeMs >= timeoutProfitMs && netPnlPct >= (settings.minTimeoutProfitNetPnlPct ?? 4.0)) {
    if (netPnlPct >= minNormalAutoCloseThreshold) {
      return {
        kind: 'FULL_CLOSE',
        reasonCode: 'TIMEOUT_PROFIT',
        reasonText: `Таймаут удержания в плюсе: ${(tradeAgeMs / 3600000).toFixed(1)}ч (PnL: +${netPnlPct.toFixed(2)}%)`,
        peakNetPnlPct,
        currentNetPnlPct: netPnlPct,
        diagnostics
      };
    } else {
      diagnostics.timeoutProfitBlockedByMinPnlThreshold = true;
    }
  }

  // PRIORITY 8: DEFAULT HOLD
  return {
    kind: 'HOLD',
    reasonCode: 'UNKNOWN',
    reasonText: 'Позиция удерживается в пределах допустимого риска',
    peakNetPnlPct,
    currentNetPnlPct: netPnlPct,
    diagnostics
  };
}
