import { getUnifiedTradeClosePnl } from '../quant.ts';
import { formatPricePrecision } from '../utils/pricePrecision.ts';
import { getCostModel, type CostModel } from './costModel.ts';
import { evaluateExitPolicy, type ExitPolicySettings } from './exitPolicy.ts';

export interface BacktestFundingEvent {
  time: number;
  rate: number;
}

export interface BacktestEntryExecution {
  orderType?: 'MARKET' | 'LIMIT';
  limitPrice?: number;
  fillRatio?: number;
  latencyMs?: number;
}

interface CostComponents {
  grossPnlUsd: number;
  feeUsd: number;
  slippageUsd: number;
  fundingUsd: number;
  netPnlUsd: number;
}

interface ReplayEvent {
  time: number;
  type: 'ENTRY' | 'DCA' | 'DCA_SKIPPED' | 'FUNDING' | 'PARTIAL_CLOSE' | 'MOVE_STOP' | 'FULL_CLOSE';
  price?: number;
  amount?: number;
  reasonCode?: string;
  value?: number;
  marginReleased?: number;
}

export interface ProductionPathReplayResult extends CostComponents {
  status: 'CLOSED' | 'NO_FILL';
  entryTime: number | null;
  closeTime: number | null;
  entryPrice: number | null;
  closePrice: number | null;
  initialMarginUsd: number;
  totalMarginUsd: number;
  filledRatio: number;
  dcaFillCount: number;
  partialCloseCount: number;
  returnOnMarginPct: number | null;
  weightedEntryPrice: number | null;
  events: ReplayEvent[];
  approximations: string[];
}

export type ProductionPathAblationPolicy = 'FULL_COMMITTEE' | 'WITHOUT_HUNTER' | 'WITHOUT_BEAR' | 'WITHOUT_AGENTS';
export type ProductionPathNoTrade = {
  status: 'NO_TRADE_BY_VARIANT' | 'NO_POSITION_IN_PRODUCTION_PATH';
  netPnlUsd: 0;
  reasonCode?: string;
};
export type ProductionPathPolicyOutcome = ProductionPathReplayResult | ProductionPathNoTrade;

export interface ProductionPathDecisionRecord {
  id: string;
  decisionTime: number;
  symbol: string;
  side: string;
  decisionStage: string;
  rejectionReasonCode?: string;
  correlationId?: string;
  agentEvaluationEligible: boolean;
  executed: boolean;
  coverage: 'COMPLETE' | 'INCOMPLETE_CANDLES' | 'NO_POSITION';
  outcome: ProductionPathReplayResult | null;
  ablation?: Record<ProductionPathAblationPolicy, ProductionPathPolicyOutcome>;
}

export function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function positive(value: unknown): value is number {
  return finite(value) && value > 0;
}

export function round(value: number): number {
  return Number(value.toFixed(8));
}

export function clone<T>(value: T): T {
  return value === undefined ? value : JSON.parse(JSON.stringify(value));
}

function emptyCosts(): CostComponents {
  return { grossPnlUsd: 0, feeUsd: 0, slippageUsd: 0, fundingUsd: 0, netPnlUsd: 0 };
}

function noFill(fillRatio: number, approximations: string[]): ProductionPathReplayResult {
  return {
    ...emptyCosts(), status: 'NO_FILL', entryTime: null, closeTime: null,
    entryPrice: null, closePrice: null, initialMarginUsd: 0, totalMarginUsd: 0,
    filledRatio: 0, dcaFillCount: 0, partialCloseCount: 0, returnOnMarginPct: null,
    weightedEntryPrice: null,
    events: [], approximations
  };
}

function inferTimeframeMs(candles: number[][]): number | null {
  const times = candles.map(c => Number(c?.[0])).filter(positive).sort((a, b) => a - b);
  if (times.length < 2) return 60_000;
  const diffs = times.slice(1).map((time, index) => time - times[index]);
  const first = diffs[0];
  return diffs.every(diff => diff === first && diff > 0) ? first : null;
}

export function validateBacktestCandles(candles: number[][], decisionTime: number): {
  complete: boolean;
  timeframeMs: number | null;
  reason?: string;
} {
  if (!Array.isArray(candles) || candles.length < 2) return { complete: false, timeframeMs: null, reason: 'AT_LEAST_TWO_CANDLES_REQUIRED' };
  let previous = -1;
  for (const candle of candles) {
    if (!Array.isArray(candle) || candle.length < 5) return { complete: false, timeframeMs: null, reason: 'MALFORMED_CANDLE' };
    const [time, open, high, low, close] = candle.slice(0, 5).map(Number);
    if (!positive(time) || ![open, high, low, close].every(positive)) {
      return { complete: false, timeframeMs: null, reason: 'NON_POSITIVE_CANDLE_VALUE' };
    }
    if (time <= decisionTime || time <= previous || high < Math.max(open, close) || low > Math.min(open, close) || high < low) {
      return { complete: false, timeframeMs: null, reason: 'NON_CHRONOLOGICAL_OR_INVALID_CANDLE' };
    }
    previous = time;
  }
  const timeframeMs = inferTimeframeMs(candles);
  if (!timeframeMs) return { complete: false, timeframeMs: null, reason: 'GAPPED_OR_NON_UNIFORM_CANDLES' };
  return { complete: true, timeframeMs };
}

export function normalizeRatio(value: unknown, fallback = 1): number {
  return finite(value) && value > 0 && value <= 1 ? value : fallback;
}

function signedFunding(side: string, notional: number, rate: number): number {
  return (side === 'LONG' ? -1 : 1) * notional * rate;
}

function exitSettings(settings: any, costModel: CostModel): ExitPolicySettings {
  return {
    ...clone(settings || {}),
    enableMultiTp: true,
    estimatedFeePct: costModel.feeRatePerSide,
    estimatedSlippagePct: costModel.slippageRoundTrip,
    costModel
  };
}

export function replayProductionTrade(
  inputTrade: any,
  candles: number[][],
  settings: any,
  options: {
    decisionTime: number;
    execution?: BacktestEntryExecution;
    defaultLatencyMs?: number;
    defaultFillRatio?: number;
    fundingEvents?: BacktestFundingEvent[];
    availableBalance?: number;
  }
): ProductionPathReplayResult {
  const approximations = [
    'Closed OHLCV only; adverse extreme precedes favorable extreme, then close',
    'Limit fills use range crossing and the configured fill ratio; queue priority is not observable',
    'Same-candle post-fill path is conservative and may include pre-fill extremes',
    'Funding cashflow uses supplied fixed-rate events and current modelled notional',
    'If no production exit triggers, the final closed candle marks a TIME_HORIZON liquidation for comparability',
    'Exchange liquidation, ADL, maintenance-margin tiers and limit-queue priority are not reconstructed from OHLCV'
  ];
  const costModel = getCostModel(settings);
  const side = inputTrade?.side === 'SHORT' ? 'SHORT' : 'LONG';
  const latencyMs = Math.max(0, Math.floor(options.execution?.latencyMs ?? options.defaultLatencyMs ?? 1000));
  const fillRatio = normalizeRatio(options.execution?.fillRatio, normalizeRatio(options.defaultFillRatio, 1));
  const orderType = options.execution?.orderType === 'LIMIT' ? 'LIMIT' : 'MARKET';
  const decisionTime = options.decisionTime;
  const timeframeMs = inferTimeframeMs(candles);
  if (!timeframeMs) return noFill(fillRatio, approximations);
  const eligible = candles.map((candle, index) => ({ candle, index }))
    .filter(({ candle }) => Number(candle[0]) + timeframeMs > decisionTime + latencyMs);
  if (eligible.length === 0) return noFill(fillRatio, approximations);

  let fillIndex = eligible[0].index;
  let entryPrice = Number(inputTrade.entryPrice);
  if (orderType === 'LIMIT') {
    const limitPrice = Number(options.execution?.limitPrice ?? inputTrade.entryPrice);
    if (!positive(limitPrice)) return noFill(fillRatio, approximations);
    const found = eligible.find(({ candle }) => Number(candle[3]) <= limitPrice && Number(candle[2]) >= limitPrice);
    if (!found) return noFill(fillRatio, approximations);
    fillIndex = found.index;
    entryPrice = limitPrice;
  } else {
    const firstOpen = Number(eligible[0].candle[1]);
    const signalPrice = Number(inputTrade?.signalPrice ?? inputTrade?.marketSnapshot?.price ?? inputTrade.entryPrice);
    if (positive(firstOpen) && positive(signalPrice)) entryPrice += firstOpen - signalPrice;
  }
  if (!positive(entryPrice)) return noFill(fillRatio, approximations);
  entryPrice = formatPricePrecision(entryPrice);

  const originalAmount = Number(inputTrade.amount ?? inputTrade.initialAmount);
  if (!positive(originalAmount)) return noFill(fillRatio, approximations);
  const initialAmount = originalAmount * fillRatio;
  const leverage = positive(inputTrade.leverage) ? Number(inputTrade.leverage) : 1;
  const trade: any = {
    ...clone(inputTrade),
    side,
    entryPrice,
    amount: initialAmount,
    initialAmount,
    leverage,
    highestPrice: entryPrice,
    lowestPrice: entryPrice,
    tpStages: Array.isArray(inputTrade.tpStages) ? clone(inputTrade.tpStages) : [],
    partialTpStepsDone: []
  };
  let currentAmount = initialAmount;
  let currentEntry = entryPrice;
  let currentStop = inputTrade.stopLoss;
  let dcaFillCount = 0;
  let partialCloseCount = 0;
  let totalMargin = initialAmount;
  let currentMargin = initialAmount;
  const costs = emptyCosts();
  const entryTime = Math.max(Number(candles[fillIndex][0]), decisionTime + latencyMs);
  const events: ReplayEvent[] = [{
    time: entryTime, type: 'ENTRY', price: entryPrice,
    amount: initialAmount, value: fillRatio, reasonCode: orderType
  }];
  trade.openTime = entryTime;
  trade.createdAt = entryTime;
  const gridOrders = Array.isArray(inputTrade.gridOrders) ? clone(inputTrade.gridOrders) : [];
  const fundingEvents = (options.fundingEvents || []).filter(event => positive(event.time) && finite(event.rate)).sort((a, b) => a.time - b.time);
  let fundingIndex = 0;
  let lastEventTime = entryTime;
  const balanceCap = positive(options.availableBalance) ? options.availableBalance! * 0.95 : Number.POSITIVE_INFINITY;

  const applyFunding = (until: number) => {
    while (fundingIndex < fundingEvents.length && fundingEvents[fundingIndex].time <= until) {
      const event = fundingEvents[fundingIndex++];
      if (event.time <= lastEventTime) continue;
      const value = signedFunding(side, currentAmount * leverage, event.rate);
      costs.fundingUsd += value;
      events.push({ time: event.time, type: 'FUNDING', value });
      lastEventTime = event.time;
    }
  };

  const closeSlice = (amount: number, price: number, time: number, reasonCode: string, partial: boolean): void => {
    if (!positive(amount) || !positive(price)) return;
    applyFunding(time);
    const result = getUnifiedTradeClosePnl(side, currentEntry, price, amount, leverage, costModel);
    const marginReleased = currentAmount > 0 ? currentMargin * Math.min(1, amount / currentAmount) : 0;
    costs.grossPnlUsd += result.grossPnlUsd;
    costs.feeUsd += result.feeUsd;
    costs.slippageUsd += result.slippageUsd;
    currentAmount = Math.max(0, currentAmount - amount);
    currentMargin = Math.max(0, currentMargin - marginReleased);
    if (partial) partialCloseCount++;
    events.push({
      time, type: partial ? 'PARTIAL_CLOSE' : 'FULL_CLOSE', price, amount,
      reasonCode, value: result.pnlUsd, marginReleased
    });
    lastEventTime = Math.max(lastEventTime, time);
  };

  let closeTime: number | null = null;
  let closePrice: number | null = null;
  const cfg = exitSettings(settings, costModel);
  for (let index = fillIndex; index < candles.length && currentAmount > 0; index++) {
    const candle = candles[index];
    const openTime = Number(candle[0]);
    const high = Number(candle[2]);
    const low = Number(candle[3]);
    const close = Number(candle[4]);
    const adverseTime = index === fillIndex ? Math.max(openTime, entryTime) : openTime;
    const favorableTime = openTime + timeframeMs / 2;
    const candleCloseTime = openTime + timeframeMs;
    const ticks = side === 'LONG'
      ? [{ price: low, time: adverseTime }, { price: high, time: favorableTime }, { price: close, time: candleCloseTime }]
      : [{ price: high, time: adverseTime }, { price: low, time: favorableTime }, { price: close, time: candleCloseTime }];
    for (const { price: tick, time } of ticks) {
      if (currentAmount <= 0 || closeTime !== null) break;
      applyFunding(time);
      trade.highestPrice = Math.max(Number(trade.highestPrice || currentEntry), tick);
      trade.lowestPrice = Math.min(Number(trade.lowestPrice || currentEntry), tick);
      trade.currentPrice = tick;
      trade.amount = currentAmount;
      trade.entryPrice = currentEntry;
      trade.stopLoss = currentStop;

      const isAdverseTick = (side === 'LONG' && tick === low) || (side === 'SHORT' && tick === high);
      if (isAdverseTick) {
        for (const order of gridOrders) {
          const price = Number(order?.price);
          const amount = Number(order?.amount);
          if (order?.executed || !positive(price) || !positive(amount)) continue;
          const crossed = side === 'LONG' ? tick <= price : tick >= price;
          if (!crossed) continue;
          if (totalMargin + amount > balanceCap) {
            events.push({ time, type: 'DCA_SKIPPED', price, amount, reasonCode: 'MARGIN_CAP' });
            order.executed = true;
            continue;
          }
          const oldNotional = currentAmount * leverage;
          const addedNotional = amount * leverage;
          currentEntry = (oldNotional + addedNotional) / ((oldNotional / currentEntry) + (addedNotional / price));
          currentAmount += amount;
          totalMargin += amount;
          currentMargin += amount;
          dcaFillCount++;
          order.executed = true;
          trade.entryPrice = currentEntry;
          trade.amount = currentAmount;
          events.push({ time, type: 'DCA', price, amount });
        }
      }

      const decision = evaluateExitPolicy(trade, {
        currentPrice: tick, bid: tick * 0.9995, ask: tick * 1.0005, currentTime: time
      }, cfg);
      if (decision.kind === 'MOVE_STOP' && positive(decision.newStopLoss)) {
        currentStop = decision.newStopLoss;
        events.push({ time, type: 'MOVE_STOP', price: tick, value: currentStop, reasonCode: decision.reasonCode });
        continue;
      }
      if (decision.kind === 'PARTIAL_CLOSE') {
        const ratio = normalizeRatio(decision.closeRatio, 0.25);
        const stage = Number.isInteger(decision.stageIndex) ? trade.tpStages[decision.stageIndex!] : undefined;
        const price = positive(stage?.targetPrice) ? stage.targetPrice : tick;
        if (stage) stage.executed = true;
        closeSlice(Math.min(currentAmount, currentAmount * ratio), price, time, decision.reasonCode, true);
        if (positive(decision.newStopLoss)) currentStop = decision.newStopLoss;
        continue;
      }
      if (decision.kind === 'FULL_CLOSE' || decision.kind === 'EMERGENCY_FULL_CLOSE') {
        const price = decision.reasonCode === 'STOP_LOSS' && positive(currentStop) ? currentStop : tick;
        closeSlice(currentAmount, price, time, decision.reasonCode, false);
        closeTime = time;
        closePrice = price;
      }
    }
  }

  if (currentAmount > 0) {
    const finalCandle = candles[candles.length - 1];
    closeTime = Number(finalCandle[0]) + timeframeMs;
    closePrice = Number(finalCandle[4]);
    closeSlice(currentAmount, closePrice, closeTime, 'TIME_HORIZON', false);
  } else if (closeTime === null && events.length > 0) {
    closeTime = events[events.length - 1].time;
    closePrice = events[events.length - 1].price ?? null;
  }
  applyFunding(closeTime ?? (Number(candles[candles.length - 1][0]) + timeframeMs));
  costs.netPnlUsd = costs.grossPnlUsd - costs.feeUsd - costs.slippageUsd + costs.fundingUsd;
  return {
    grossPnlUsd: round(costs.grossPnlUsd), feeUsd: round(costs.feeUsd),
    slippageUsd: round(costs.slippageUsd), fundingUsd: round(costs.fundingUsd),
    netPnlUsd: round(costs.netPnlUsd), status: 'CLOSED', entryTime, closeTime,
    entryPrice, closePrice, initialMarginUsd: round(initialAmount), totalMarginUsd: round(totalMargin),
    filledRatio: fillRatio, dcaFillCount, partialCloseCount,
    returnOnMarginPct: totalMargin > 0 ? round((costs.netPnlUsd / totalMargin) * 100) : null,
    weightedEntryPrice: round(currentEntry),
    events, approximations
  };
}
