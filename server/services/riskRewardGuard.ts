import { roundTripCostPct, type CostModel } from './costModel.ts';
import { computeTradeRiskUsd } from './realRiskGuard.ts';

export interface ExpectedNetEntryResult {
  approved: boolean;
  reason?: string;
  grossTargetPct: number;
  roundTripCostPct: number;
  expectedNetPct: number;
}

export function evaluateExpectedNetEntry(params: {
  side: 'LONG' | 'SHORT';
  entryPrice: number;
  takeProfit: number;
  leverage: number;
  costModel: CostModel;
  minExpectedNetPct?: number;
}): ExpectedNetEntryResult {
  const { side, entryPrice, takeProfit, leverage, costModel } = params;
  const minExpectedNetPct = params.minExpectedNetPct ?? 0;
  const directionValid = Number.isFinite(entryPrice) && entryPrice > 0 && Number.isFinite(takeProfit) && takeProfit > 0
    && (side === 'LONG' ? takeProfit > entryPrice : takeProfit < entryPrice);
  const grossTargetPct = directionValid
    ? ((side === 'LONG' ? takeProfit - entryPrice : entryPrice - takeProfit) / entryPrice) * 100 * Math.max(1, leverage)
    : 0;
  const costsPct = roundTripCostPct(costModel) * 100 * Math.max(1, leverage);
  const expectedNetPct = grossTargetPct - costsPct;
  const approved = directionValid && expectedNetPct > minExpectedNetPct;
  return {
    approved,
    ...(!approved ? { reason: directionValid ? 'EXPECTED_NET_BELOW_COSTS' : 'INVALID_TP_GEOMETRY' } : {}),
    grossTargetPct: Number(grossTargetPct.toFixed(6)),
    roundTripCostPct: Number(costsPct.toFixed(6)),
    expectedNetPct: Number(expectedNetPct.toFixed(6))
  };
}

export function evaluateClusterConcentration(params: {
  side?: string;
  signalFamily?: string;
  openRealTrades: any[];
  additionalRiskUsd: number;
  equityUsd: number;
  maxClusterRiskPct?: number;
}): { approved: boolean; reason?: string; clusterRiskPct: number; maxClusterRiskPct: number } {
  const maxClusterRiskPct = params.maxClusterRiskPct ?? 1.5;
  const side = String(params.side || 'UNKNOWN').toUpperCase();
  const family = params.signalFamily || 'UNCLASSIFIED';
  const existingRisk = (Array.isArray(params.openRealTrades) ? params.openRealTrades : [])
    .filter(trade => String(trade?.side || 'UNKNOWN').toUpperCase() === side)
    .filter(trade => (trade.signalFamily || trade.matchedPattern || 'UNCLASSIFIED') === family)
    .reduce((sum, trade) => sum + computeTradeRiskUsd(trade), 0);
  const clusterRiskPct = params.equityUsd > 0
    ? ((existingRisk + Math.max(0, params.additionalRiskUsd)) / params.equityUsd) * 100
    : Number.POSITIVE_INFINITY;
  return {
    approved: clusterRiskPct <= maxClusterRiskPct,
    ...(clusterRiskPct > maxClusterRiskPct ? { reason: 'real_guard_cluster_concentration' } : {}),
    clusterRiskPct: Number(clusterRiskPct.toFixed(6)),
    maxClusterRiskPct
  };
}
