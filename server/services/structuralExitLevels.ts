/**
 * Structural Exit Levels Calculator
 *
 * Вычисление структурного Stop-Loss (привязанного к локальным экстремумам 5m + буфер ATR)
 * и структурной лестницы Take-Profit TP1-TP4 (привязанной к swing-уровням 1h с волатильностным полом и потолком).
 *
 * Единый источник истины для Virtual и Real режимов автопилота.
 */
import { formatPricePrecision } from '../utils/pricePrecision.ts';

/**
 * Доля ATR, используемая в качестве защитного буфера за пределами локального экстремума 5m
 */
export const STRUCTURAL_SL_ATR_BUFFER_RATIO = 0.15;

/**
 * Запасной нейтральный процент Stop-Loss (1.5%), если структурный уровень оказался на неверной стороне от цены
 */
export const DEFAULT_FALLBACK_SL_RATIO = 0.015;

/**
 * Минимальная нижняя граница для R:R Guard по отношению к TP1 (1.2%)
 */
export const MIN_RR_GUARD_TP1_BOUND = 0.012;

/**
 * Множитель R:R Guard: Stop-Loss ограничен максимум 1.8x от дистанции первого TP
 */
export const RR_GUARD_TP1_MULTIPLIER = 1.8;

/**
 * Минимально допустимый процент движения цены для Stop-Loss (1.0% - защита от рыночного шума и спреда WEEX)
 */
export const MIN_SL_PCT = 0.010;

/**
 * Максимально допустимый процент движения цены для Stop-Loss (2.2%)
 */
export const MAX_SL_PCT = 0.022;

/**
 * Множитель потолка для структурного TP4 относительно волатильностного пола (максимум в 3 раза дальше пола)
 */
export const TP_CAP_MULTIPLIER = 3.0;

/**
 * Доли дистанции TP4 для лестницы фиксации прибыли TP1-TP4
 */
export const TP_STAGE1_RATIO = 0.30;
export const TP_STAGE2_RATIO = 0.55;
export const TP_STAGE3_RATIO = 0.80;
export const TP_STAGE4_RATIO = 1.00;

export interface StructuralStopLossParams {
  isSellSignal: boolean;
  referencePrice: number;
  localLow5m: number;
  localHigh5m: number;
  atr: number;
  dAutoTp1OrDRealTp1: number;
  volatilityPct?: number;
}

export interface StructuralStopLossResult {
  stopLoss: number;
  slPct: number;
}

/**
 * Вычисляет структурный Stop-Loss с привязкой к 5m экстремумам и защитой R:R Guard
 */
export function calculateStructuralStopLoss(params: {
  isSellSignal: boolean;
  referencePrice: number;
  localLow5m: number;
  localHigh5m: number;
  atr: number;
  dAutoTp1OrDRealTp1: number;
  volatilityPct?: number;
}): { stopLoss: number; slPct: number } {
  const { isSellSignal, referencePrice, localLow5m, localHigh5m, atr, dAutoTp1OrDRealTp1, volatilityPct } = params;

  if (!referencePrice || referencePrice <= 0) {
    return { stopLoss: 0, slPct: DEFAULT_FALLBACK_SL_RATIO };
  }

  const safeAtr = (atr && !isNaN(atr) && atr > 0) ? atr : referencePrice * DEFAULT_FALLBACK_SL_RATIO;
  const buffer = safeAtr * STRUCTURAL_SL_ATR_BUFFER_RATIO;

  let structuralDistance: number;
  if (isSellSignal) {
    // SHORT: стоп за локальный хай + буфер
    structuralDistance = (localHigh5m + buffer) - referencePrice;
  } else {
    // LONG: стоп за локальный лой - буфер
    structuralDistance = referencePrice - (localLow5m - buffer);
  }

  // Если уровень на неверной стороне (устаревшие/недостаточные данные) — запасной дефолт 1.5%
  if (structuralDistance <= 0 || isNaN(structuralDistance)) {
    structuralDistance = referencePrice * DEFAULT_FALLBACK_SL_RATIO;
  }

  let effectiveMinSl = MIN_SL_PCT;
  let effectiveMaxSl = MAX_SL_PCT;
  if (typeof volatilityPct === 'number' && Number.isFinite(volatilityPct) && volatilityPct >= 5.0) {
    effectiveMinSl = Math.min(0.0145, Math.max(MIN_SL_PCT, (safeAtr / referencePrice) * 0.65));
    effectiveMaxSl = Math.min(0.026, MAX_SL_PCT + 0.004);
  }

  const structuralSlPct = structuralDistance / referencePrice;
  const maxSlBoundByTp1 = Math.max(MIN_RR_GUARD_TP1_BOUND, (dAutoTp1OrDRealTp1 / 100) * RR_GUARD_TP1_MULTIPLIER);
  const finalSlPct = Math.min(effectiveMaxSl, Math.max(effectiveMinSl, Math.min(structuralSlPct, maxSlBoundByTp1)));

  const rawStopLoss = isSellSignal
    ? referencePrice * (1 + finalSlPct)
    : referencePrice * (1 - finalSlPct);

  return {
    stopLoss: formatPricePrecision(rawStopLoss),
    slPct: finalSlPct
  };
}

export interface StructuralTpLadderParams {
  isSellSignal: boolean;
  referencePrice: number;
  swingHigh1h: number;
  swingLow1h: number;
  dAutoTp4OrDRealTp4Floor: number;
  frontRunPct?: number;
}

export interface StructuralTpLadderResult {
  stage1: number;
  stage2: number;
  stage3: number;
  stage4: number;
  tp4DistancePct: number;
}

/**
 * Вычисляет структурную лестницу TP1-TP4 с привязкой к 1h swing-уровням
 */
export function calculateStructuralTpLadder(params: {
  isSellSignal: boolean;
  referencePrice: number;
  swingHigh1h: number;
  swingLow1h: number;
  dAutoTp4OrDRealTp4Floor: number;
  frontRunPct?: number;
}): { stage1: number; stage2: number; stage3: number; stage4: number; tp4DistancePct: number } {
  const { isSellSignal, referencePrice, swingHigh1h, swingLow1h, dAutoTp4OrDRealTp4Floor, frontRunPct } = params;

  if (!referencePrice || referencePrice <= 0) {
    return { stage1: 0, stage2: 0, stage3: 0, stage4: 0, tp4DistancePct: 0 };
  }

  // 1. Структурная дистанция до ключевого 1h swing-уровня (с опциональным буфером опережения ликвидности)
  let structuralDistance: number;
  if (isSellSignal) {
    structuralDistance = referencePrice - swingLow1h;
  } else {
    structuralDistance = swingHigh1h - referencePrice;
  }
  const safeFrontRun = (typeof frontRunPct === 'number' && Number.isFinite(frontRunPct) && frontRunPct > 0)
    ? referencePrice * (frontRunPct / 100)
    : 0;
  if (structuralDistance > 0 && safeFrontRun > 0) {
    structuralDistance = Math.max(0, structuralDistance - safeFrontRun);
  }

  // 2. Волатильностный пол (абсолютная дистанция)
  const safeFloorPct = (dAutoTp4OrDRealTp4Floor && !isNaN(dAutoTp4OrDRealTp4Floor) && dAutoTp4OrDRealTp4Floor > 0)
    ? dAutoTp4OrDRealTp4Floor
    : 4.50;
  const floorDistance = referencePrice * (safeFloorPct / 100);

  // 3. Потолок: не более чем в 3 раза дальше волатильностного пола
  const capDistance = floorDistance * TP_CAP_MULTIPLIER;

  // 4. Клампинг и обработка неверной стороны
  let finalTp4Distance: number;
  if (structuralDistance <= 0 || isNaN(structuralDistance)) {
    finalTp4Distance = floorDistance;
  } else {
    finalTp4Distance = Math.min(capDistance, Math.max(floorDistance, structuralDistance));
  }

  // 5. Дистанция TP4 в процентах
  const tp4DistancePct = (finalTp4Distance / referencePrice) * 100;

  // 6. 4 стадии лестницы фиксации прибыли (0.30, 0.55, 0.80, 1.00)
  const directionSign = isSellSignal ? -1 : 1;
  const stage1 = referencePrice + directionSign * TP_STAGE1_RATIO * finalTp4Distance;
  const stage2 = referencePrice + directionSign * TP_STAGE2_RATIO * finalTp4Distance;
  const stage3 = referencePrice + directionSign * TP_STAGE3_RATIO * finalTp4Distance;
  const stage4 = referencePrice + directionSign * TP_STAGE4_RATIO * finalTp4Distance;

  // 7. Масштабо-зависимое округление цен
  return {
    stage1: formatPricePrecision(stage1),
    stage2: formatPricePrecision(stage2),
    stage3: formatPricePrecision(stage3),
    stage4: formatPricePrecision(stage4),
    tp4DistancePct: Number(tp4DistancePct.toFixed(5))
  };
}

/**
 * Вычисляет реалистичный волатильностный пол для TP4 с учетом направления относительно режима рынка и плеча
 */
export function computeTp4FloorPct(params: {
  volSqueezeFactor: number;
  isCounterTrend: boolean;
  leverage: number;
  minNetPnlPct?: number;
}): number {
  const safeFactor = Number.isFinite(params.volSqueezeFactor) && params.volSqueezeFactor > 0
    ? params.volSqueezeFactor
    : 1.0;
  const safeLev = Math.max(1, Number(params.leverage || 1));
  const minNetPct = Math.max(2.0, Number(params.minNetPnlPct ?? 6.0));
  // Минимальное движение цены, чтобы TP4 гарантированно покрыл minNetPnlPct + круговую комиссию (~0.20% цены)
  const minPriceMoveForNetPct = (minNetPct / (safeLev * 100) + 0.0020) * 100;

  const baseFloor = params.isCounterTrend
    ? Math.max(3.00, Math.min(4.20, 3.60 * safeFactor))
    : Math.max(4.50, Math.min(6.50, 5.50 * safeFactor));

  return Number(Math.max(baseFloor, minPriceMoveForNetPct).toFixed(2));
}

export interface SyncedTpStage {
  targetPrice: number;
  targetPercent: number;
  closeRatio: number;
  executed: boolean;
}

/**
 * Синхронизирует лестницу tpStages с фактической ценой входа, wall-adjusted TP и вычисляет точный targetPercent от targetPrice
 */
export function buildSyncedTpStages(params: {
  isSellSignal: boolean;
  entryPrice: number;
  tpLadder: StructuralTpLadderResult;
  wallAdjustedTp?: number;
  closeRatios: number[];
  leverage?: number;
}): { takeProfit: number; tpStages: SyncedTpStage[] } {
  const { isSellSignal, entryPrice, tpLadder, wallAdjustedTp, closeRatios, leverage } = params;
  const isValidWallTp = typeof wallAdjustedTp === 'number' && Number.isFinite(wallAdjustedTp) && wallAdjustedTp > 0 &&
    (isSellSignal ? wallAdjustedTp < entryPrice : wallAdjustedTp > entryPrice);

  const finalTp4 = isValidWallTp ? formatPricePrecision(wallAdjustedTp!) : tpLadder.stage4;
  const rawDist = Math.abs(tpLadder.stage4 - entryPrice);
  const finalDist = Math.abs(finalTp4 - entryPrice);
  const directionSign = isSellSignal ? -1 : 1;

  // Если стаканная стена сжала TP4 ближе исходного stage4, масштабируем TP1..TP3 пропорционально, чтобы ступени не уходили за TP4
  const needRescale = isValidWallTp && rawDist > 0 && finalDist < rawDist * 0.999;
  const s1Price = needRescale ? formatPricePrecision(entryPrice + directionSign * finalDist * TP_STAGE1_RATIO) : tpLadder.stage1;
  const s2Price = needRescale ? formatPricePrecision(entryPrice + directionSign * finalDist * TP_STAGE2_RATIO) : tpLadder.stage2;
  const s3Price = needRescale ? formatPricePrecision(entryPrice + directionSign * finalDist * TP_STAGE3_RATIO) : tpLadder.stage3;

  const pctOf = (target: number) => entryPrice > 0
    ? Number(((Math.abs(target - entryPrice) / entryPrice) * 100).toFixed(2))
    : 0;

  let r0 = closeRatios[0] || 0.25;
  let r1 = closeRatios[1] || 0.30;
  let r2 = closeRatios[2] || 0.25;

  // При небольшом плече и малой дистанции TP1 (<4% gross PnL) не сбрасываем 55-60% позиции сразу:
  // ограничиваем TP1 до 35% и переносим остаток в TP2/TP3, сохраняя перенос SL в безубыток на TP1
  if (typeof leverage === 'number' && Number.isFinite(leverage) && leverage > 0) {
    const tp1GrossPnlPct = pctOf(s1Price) * leverage;
    if (tp1GrossPnlPct < 4.0 && r0 > 0.35) {
      const excess = r0 - 0.35;
      r0 = 0.35;
      r1 = Number((r1 + excess * 0.6).toFixed(4));
      r2 = Number((r2 + excess * 0.4).toFixed(4));
    }
  }

  return {
    takeProfit: finalTp4,
    tpStages: [
      { targetPrice: s1Price, targetPercent: pctOf(s1Price), closeRatio: r0, executed: false },
      { targetPrice: s2Price, targetPercent: pctOf(s2Price), closeRatio: r1, executed: false },
      { targetPrice: s3Price, targetPercent: pctOf(s3Price), closeRatio: r2, executed: false },
      { targetPrice: finalTp4, targetPercent: pctOf(finalTp4), closeRatio: 1.0, executed: false }
    ]
  };
}

