export interface TradeCostModel {
  feeRatePerSide: number;
  slippageRoundTrip: number;
  version: number;
  slippageTierModelEnabled?: boolean;
}

export const DEFAULT_TRADE_COST_MODEL: TradeCostModel = {
  feeRatePerSide: 0.0006,
  slippageRoundTrip: 0.0004,
  version: 2,
  slippageTierModelEnabled: false
};

export interface EstimatedTradePnl {
  pnlUsd: number;
  pnlPercent: number;
  grossPnlUsd: number;
  feeUsd: number;
  slippageUsd: number;
  leveragedPct: number;
}

const ZERO_ESTIMATED_PNL: EstimatedTradePnl = {
  pnlUsd: 0,
  pnlPercent: 0,
  grossPnlUsd: 0,
  feeUsd: 0,
  slippageUsd: 0,
  leveragedPct: 0
};

export function normalizeTradeCostModel(value: any): TradeCostModel {
  const feeRatePerSide = typeof value?.feeRatePerSide === 'number' &&
    Number.isFinite(value.feeRatePerSide) && value.feeRatePerSide >= 0
    ? value.feeRatePerSide
    : DEFAULT_TRADE_COST_MODEL.feeRatePerSide;
  const slippageRoundTrip = typeof value?.slippageRoundTrip === 'number' &&
    Number.isFinite(value.slippageRoundTrip) && value.slippageRoundTrip >= 0
    ? value.slippageRoundTrip
    : DEFAULT_TRADE_COST_MODEL.slippageRoundTrip;
  const version = typeof value?.version === 'number' && Number.isFinite(value.version)
    ? value.version
    : DEFAULT_TRADE_COST_MODEL.version;

  return {
    feeRatePerSide,
    slippageRoundTrip,
    version,
    slippageTierModelEnabled: value?.slippageTierModelEnabled === true
  };
}

/**
 * Оценка чистого результата по той же модели, что и серверное закрытие.
 * hasActualPrice=false запрещает подмену рыночной цены ценой входа.
 */
export function calculateEstimatedTradePnl(
  side: string,
  entryPrice: number,
  currentPrice: number,
  amount: number,
  leverage: number,
  costModel: TradeCostModel = DEFAULT_TRADE_COST_MODEL,
  hasActualPrice: boolean = true
): EstimatedTradePnl {
  if (!hasActualPrice) return { ...ZERO_ESTIMATED_PNL };

  const unleveragedPct = side === 'SHORT'
    ? ((entryPrice - currentPrice) / entryPrice) * 100
    : ((currentPrice - entryPrice) / entryPrice) * 100;
  const leveragedPct = unleveragedPct * leverage;
  const grossPnlUsd = amount * (leveragedPct / 100);
  const feeUsd = amount * leverage * (costModel.feeRatePerSide * 2);
  const slippageUsd = amount * leverage * costModel.slippageRoundTrip;
  const pnlUsd = grossPnlUsd - feeUsd - slippageUsd;
  const pnlPercent = amount > 0
    ? (pnlUsd / amount) * 100
    : leveragedPct - (costModel.feeRatePerSide * 2 + costModel.slippageRoundTrip) * leverage * 100;

  return {
    pnlUsd,
    pnlPercent,
    grossPnlUsd,
    feeUsd,
    slippageUsd,
    leveragedPct
  };
}
