import type { ExitPolicySettings } from './exitPolicy.ts';
import { getCostModel } from './costModel.ts';

/**
 * Builds the canonical deterministic exit settings without copying trading
 * credentials or unrelated settings. Used by live/paper exits and by the
 * observation-only forward evaluator so both share the same policy defaults.
 */
export function buildExitPolicyConfig(globalSettings: any, trade: any): ExitPolicySettings {
  const s = globalSettings || {};
  const cfg: ExitPolicySettings = {
    minNormalAutoCloseNetPnlPct: s.minNormalAutoCloseNetPnlPct ?? s.exitMinNormalAutoCloseNetPnlPct ?? 6.0,
    minPttpActivationNetPnlPct: s.minPttpActivationNetPnlPct ?? s.exitMinPttpActivationNetPnlPct ?? 12.0,
    minPttpPeakNetPnlPct: s.minPttpPeakNetPnlPct ?? s.exitMinPttpPeakNetPnlPct ?? 18.0,
    pttpTrailingDropPct: s.pttpTrailingDropPct ?? s.exitPttpTrailingDropPct ?? 35.0,
    maxLifetimeHours: s.maxLifetimeHours ?? s.exitMaxLifetimeHours ?? 24,
    allowEmergencyMaxLifetime: s.allowEmergencyMaxLifetime ?? s.exitAllowEmergencyMaxLifetime ?? true,
    timeoutProfitHours: s.timeoutProfitHours ?? s.exitTimeoutProfitHours ?? 18,
    minTimeoutProfitNetPnlPct: s.minTimeoutProfitNetPnlPct ?? s.exitMinTimeoutProfitNetPnlPct ?? 6.0,
    enableStagnationTimeout: s.enableStagnationTimeout ?? s.exitEnableStagnationTimeout ?? true,
    timeoutStagnationHours: s.timeoutStagnationHours ?? s.exitTimeoutStagnationHours ?? 8.0,
    maxStagnationPnlPct: s.maxStagnationPnlPct ?? s.exitMaxStagnationPnlPct ?? 0.5,
    enableMultiTp: trade.isMultiTp !== false,
    multiTpTargets: trade.tpStages,
    bypassProfitFloorForMultiTp: s.bypassProfitFloorForMultiTp ?? s.exitBypassProfitFloorForMultiTp ?? true,
    bypassProfitFloorForPrimaryTp: s.bypassProfitFloorForPrimaryTp ?? s.exitBypassProfitFloorForPrimaryTp ?? true,
    enableTrailingStop: s.enableTrailingStop ?? s.exitEnableTrailingStop ?? true,
    trailingStopTriggerPnlPct: s.trailingStopTriggerPnlPct ?? s.exitTrailingTriggerPct ?? 14.0,
    trailingStopDistancePct: s.trailingStopDistancePct ?? s.exitTrailingDistancePct ?? 3.0
  };

  if (s.costModel !== undefined || s.estimatedFeePct !== undefined) {
    const costModel = getCostModel(s);
    cfg.estimatedFeePct = costModel.feeRatePerSide;
    cfg.estimatedSlippagePct = costModel.slippageRoundTrip;
    cfg.costModel = costModel;
  }

  return cfg;
}
