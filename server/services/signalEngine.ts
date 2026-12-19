import type { SignalData, TradingMode } from '../types/trading.ts';
import { formatPricePrecision, formatPriceStr } from '../utils/pricePrecision.ts';

export interface PatternAnalysisResult {
  patternName: string;
  isShortSetup?: boolean;
  isSpotBuySetup?: boolean;
  signalType: 'SHORT' | 'LONG' | 'NEUTRAL';
  scoreBonus: number;
  reason: string;
  spotDcaLadder?: Array<{
    step: number;
    price: number;
    percentDip: number;
    allocationPct: number;
    label: string;
  }>;
}

/**
 * Анализ 1m/15m свечей на наличие паттернов фьючерсного шорт-скальпинга:
 * 1. SAR Peak Reversal
 * 2. Liquidity Sweep (длинный фитиль сверху)
 * 3. Parabolic Exhaustion (параболический выстрел с затуханием)
 */
export function analyzeShortScalpPatterns(
  price: number,
  high: number,
  low: number,
  open: number,
  vwap: number,
  sar: number,
  change24h: number,
  volume24h: number,
  avgVolume: number,
  rsi?: number
): PatternAnalysisResult {
  const candleRange = high - low;
  const upperWick = high - Math.max(open, price);
  const wickRatio = candleRange > 0 ? upperWick / candleRange : 0;
  
  const isSarBearish = sar > price;
  const isBelowVwap = price <= vwap;
  const isVolumeSpike = avgVolume > 0 && volume24h > avgVolume * 2.0;
  const currentRsi = rsi ?? 50;

  // 1. Паттерн "Слив" (SAR Peak Reversal после движения >= 7%)
  if (change24h >= 7 && isSarBearish && wickRatio >= 0.40) {
    return {
      patternName: 'SAR Peak Reversal (Слив)',
      isShortSetup: true,
      signalType: 'SHORT',
      scoreBonus: 35,
      reason: `Рост 24ч +${change24h.toFixed(1)}%, медвежий SAR, верхний фитиль ${(wickRatio * 100).toFixed(0)}%`
    };
  }

  // 2. Паттерн "Снятие ликвидности" (Liquidity Sweep сверху)
  if (wickRatio >= 0.50 && isBelowVwap && isSarBearish) {
    return {
      patternName: 'Liquidity Sweep (Снятие ликвидности)',
      isShortSetup: true,
      signalType: 'SHORT',
      scoreBonus: 40,
      reason: `Отказ от хая (фитиль ${(wickRatio * 100).toFixed(0)}%), уход ниже VWAP ($${formatPriceStr(vwap)}) и медвежий SAR`
    };
  }

  // 3. Вертикальное истощение / Кульминация пампа (Pump Exhaustion)
  if ((change24h >= 10 || currentRsi >= 75) && isVolumeSpike && isSarBearish) {
    return {
      patternName: 'Parabolic Exhaustion (Кульминация пампа)',
      isShortSetup: true,
      signalType: 'SHORT',
      scoreBonus: 35,
      reason: `Экспоненциальный выстрел (+${change24h.toFixed(1)}%), RSI ${currentRsi.toFixed(0)} с аномальным объемом и медвежьим SAR`
    };
  }

  // 4. Сопротивление VWAP + Медвежий тренд (симметричный аналог Support Bounce)
  if (isBelowVwap && isSarBearish && wickRatio >= 0.30 && change24h >= -15.0 && change24h <= 4.0) {
    return {
      patternName: 'Resistance Rejection Below VWAP (Отбой от сопротивления)',
      isShortSetup: true,
      signalType: 'SHORT',
      scoreBonus: 30,
      reason: `Удержание ниже VWAP ($${formatPriceStr(vwap)}) с медвежьим SAR и подтверждением отбоя`
    };
  }

  return {
    patternName: 'NEUTRAL',
    isShortSetup: false,
    signalType: 'NEUTRAL',
    scoreBonus: 0,
    reason: 'Паттерны шорт-скальпинга не обнаружены'
  };
}

/**
 * Анализ 1m/15m свечей на наличие паттернов фьючерсного лонг-скальпинга (по правилам базы знаний):
 * 1. SAR Bottom Reversal (Отскок со дна после пролива с подтверждением SAR)
 * 2. Liquidity Sweep Low (Снятие ликвидности снизу / отказ от продолжения падения / пинбар)
 * 3. Parabolic Exhaustion Dump (Кульминация продаж с объемом и разворотом)
 * 4. Floor Support Rebound (Отскок от подтвержденной плиты поддержки)
 */
export function analyzeLongScalpPatterns(
  price: number,
  high: number,
  low: number,
  open: number,
  vwap: number,
  sar: number,
  change24h: number,
  volume24h: number,
  avgVolume: number,
  rsi?: number
): PatternAnalysisResult {
  const candleRange = high - low;
  const lowerWick = Math.min(open, price) - low;
  const wickRatio = candleRange > 0 ? lowerWick / candleRange : 0;
  
  const isSarBullish = sar < price;
  const isAboveVwap = price >= vwap;
  const isVolumeSpike = avgVolume > 0 && volume24h > avgVolume * 2.0;
  const currentRsi = rsi ?? 50;

  // 1. Паттерн "Отскок со дна" (SAR Bottom Reversal после глубокого пролива <= -7%)
  if (change24h <= -7 && isSarBullish && wickRatio >= 0.40) {
    return {
      patternName: 'SAR Bottom Reversal (Отскок со дна)',
      signalType: 'LONG',
      scoreBonus: 35,
      reason: `Просадка 24ч ${change24h.toFixed(1)}%, бычий SAR, нижний фитиль откупа ${(wickRatio * 100).toFixed(0)}%`
    };
  }

  // 2. Паттерн "Снятие ликвидности снизу" (Bottom Liquidity Sweep)
  if (wickRatio >= 0.50 && isAboveVwap && isSarBullish) {
    return {
      patternName: 'Liquidity Sweep Low (Снятие ликвидности снизу)',
      signalType: 'LONG',
      scoreBonus: 40,
      reason: `Отказ от лоя (фитиль ${(wickRatio * 100).toFixed(0)}%), возврат выше VWAP ($${formatPriceStr(vwap)}) и бычий SAR`
    };
  }

  // 3. Кульминация сброса (Dump Exhaustion / Oversold Spike)
  if ((change24h <= -10 || currentRsi <= 25) && isVolumeSpike && isSarBullish) {
    return {
      patternName: 'Dump Exhaustion (Кульминация сброса)',
      signalType: 'LONG',
      scoreBonus: 35,
      reason: `Экстремальный пролив (${change24h.toFixed(1)}%), RSI ${currentRsi.toFixed(0)} с аномальным объемом и бычьим SAR`
    };
  }

  // 4. Поддержка VWAP + Бычий тренд
  if (isAboveVwap && isSarBullish && wickRatio >= 0.30 && change24h >= -4.0 && change24h <= 15) {
    return {
      patternName: 'Support Bounce Above VWAP (Отскок от поддержки)',
      signalType: 'LONG',
      scoreBonus: 30,
      reason: `Удержание выше VWAP ($${formatPriceStr(vwap)}) с бычьим SAR и подтверждением откупа`
    };
  }

  return {
    patternName: 'NEUTRAL',
    signalType: 'NEUTRAL',
    scoreBonus: 0,
    reason: 'Паттерны лонг-скальпинга не обнаружены'
  };
}

/**
 * Продвинутая стратегия для Спотовой торговли (Spot Strategy):
 * 1. Spot Accumulation & Consolidation Breakout (Накопление / Пробой консолидации выше VWAP)
 * 2. Spot Oversold Dip Recovery (Откуп просадки / Нижний тень-откуп при сильном падении)
 * 3. Spot Momentum Trend Following (Бычий импульс с растущим объемом)
 */
export function analyzeSpotAccumulationPatterns(
  price: number,
  high: number,
  low: number,
  open: number,
  vwap: number,
  sar: number,
  rsi: number,
  change24h: number,
  volume24h: number,
  avgVolume: number
): PatternAnalysisResult {
  const candleRange = high - low;
  const lowerWick = Math.min(open, price) - low;
  const lowerWickRatio = candleRange > 0 ? lowerWick / candleRange : 0;

  const isSarBullish = sar < price;
  const isAboveVwap = price >= vwap;
  const isVolumeSpike = avgVolume > 0 && volume24h > avgVolume * 2.0;

  // Helper to construct Spot DCA Buy Ladder (3 tiers: Market Entry 30%, -3.5% Dip 35%, -7.5% Deep Support 35%)
  const makeSpotLadder = (p: number) => [
    { step: 1, price: formatPricePrecision(p), percentDip: 0, allocationPct: 30, label: 'Базовый Спот Влив (30%)' },
    { step: 2, price: formatPricePrecision(p * 0.965), percentDip: -3.5, allocationPct: 35, label: 'DCA Накопление -3.5% (35%)' },
    { step: 3, price: formatPricePrecision(p * 0.925), percentDip: -7.5, allocationPct: 35, label: 'Глубокое DCA Накопление -7.5% (35%)' }
  ];

  // 1. Откуп дипа / Перепроданность (Spot Oversold Dip Recovery)
  if ((change24h <= -2.5 || lowerWickRatio >= 0.35) && rsi <= 45) {
    return {
      patternName: 'Spot Oversold Dip Recovery (Откуп дна)',
      isSpotBuySetup: true,
      signalType: 'LONG',
      scoreBonus: 40,
      reason: `Просадка 24ч ${change24h.toFixed(1)}%, RSI ${rsi.toFixed(0)}, откуп снизу ${(lowerWickRatio * 100).toFixed(0)}%`,
      spotDcaLadder: makeSpotLadder(price)
    };
  }

  // 2. Пробой консолидации выше VWAP (Spot Consolidation Breakout)
  if (isAboveVwap && (isSarBullish || rsi >= 45) && (avgVolume === 0 || volume24h >= avgVolume * 1.1) && rsi <= 72) {
    return {
      patternName: 'Spot Accumulation & Breakout (Пробой консолидации)',
      isSpotBuySetup: true,
      signalType: 'LONG',
      scoreBonus: 35,
      reason: `Закрепление выше VWAP ($${formatPriceStr(vwap)}), бычий SAR/RSI (${rsi.toFixed(0)}), поджатие объемов`,
      spotDcaLadder: makeSpotLadder(price)
    };
  }

  // 3. Трендовый импульс Спота (Spot Momentum Trend)
  if (change24h >= 1.5 && change24h <= 25 && isAboveVwap && isSarBullish && rsi >= 48) {
    return {
      patternName: 'Spot Momentum Trend (Трендовое накопление)',
      isSpotBuySetup: true,
      signalType: 'LONG',
      scoreBonus: 30,
      reason: `Рост 24ч +${change24h.toFixed(1)}%, бычий SAR и VWAP поддержка`,
      spotDcaLadder: makeSpotLadder(price)
    };
  }

  // 4. Пинбар-Откуп или Локальное Дно (Spot Bottom Reversal)
  if (lowerWickRatio >= 0.40 || rsi <= 35) {
    return {
      patternName: 'Spot Bottom Reversal (Разворот дна)',
      isSpotBuySetup: true,
      signalType: 'LONG',
      scoreBonus: 35,
      reason: `Длинный фитиль откупа снизу (${(lowerWickRatio * 100).toFixed(0)}%) / перепроданный RSI ${rsi.toFixed(0)}`,
      spotDcaLadder: makeSpotLadder(price)
    };
  }

  return {
    patternName: 'NEUTRAL',
    isSpotBuySetup: false,
    signalType: 'NEUTRAL',
    scoreBonus: 0,
    reason: 'Паттерны спотового накопления не обнаружены'
  };
}

/**
 * Реестр заблокированных паттернов с низким винрейтом (<45%)
 */
export interface BlacklistedPatternInfo {
  until: number;
  reason: string;
  winRate: number;
}

export function extractPatternFromTrade(t: any): string | null {
  if (!t) return null;
  const raw = t.triggerPattern ||
              t.pattern ||
              t.decisionTrace?.triggerPattern ||
              t.patternName ||
              t.matchedPattern ||
              (t.decisionTrace?.agentVotes && t.decisionTrace.agentVotes.map((v: any) => v.reason).find((r: string) => r && r.includes('Обнаружен паттерн'))) ||
              (Array.isArray(t.matchedRuleIds) && t.matchedRuleIds.find((r: string) => !r.startsWith('RULE_')));
  if (typeof raw === 'string') {
    const clean = raw.replace(/^Обнаружен паттерн\s*["«]/, '').replace(/["»]$/, '').trim();
    if (clean && clean !== 'GENERAL' && clean !== 'OPEN' && clean !== 'CLOSE' && clean !== 'AVERAGE') {
      return clean;
    }
  }
  return null;
}

// Реестр защищенных ключевых паттернов стратегии согласно RULE[AGENTS_md],
// которые никогда не должны блокироваться динамической статистикой
export const PROTECTED_CORE_PATTERNS = [
  'ИДЕАЛЬНЫЙ ШОРТ',
  'ИДЕАЛЬНЫЙ ЛОНГ',
  '1m Spire',
  'Шпиль',
  'False Breakout',
  'Ложный пробой',
  'Wick Zone Retest',
  'Ретест фитиля',
  'Bottom Wick Retest',
  'Ретест дна',
  'EXTREME OVERSOLD DIP',
  'EXTREME OVERBOUGHT PEAK',
  'Volume Climax Bottom',
  'Volume Climax (Predictive Dump)',
  'Vertical Exhaustion',
  'Разворот пролива',
  'Reversal from Dump',
  'BOS/ChoCh'
];

export function isPatternProtected(patternName: string): boolean {
  if (!patternName) return false;
  const lower = patternName.toLowerCase();
  return PROTECTED_CORE_PATTERNS.some(p => lower.includes(p.toLowerCase()));
}

// Инициализируем реестр с верифицированными убыточными SAR-паттернами из истории бэктеста
let blacklistedPatternsMap: Record<string, BlacklistedPatternInfo> = {
  '💥 ПРОЛИВ (SAR Bottom Reversal)': {
    until: Date.now() + 365 * 24 * 3600 * 1000,
    reason: 'Исторический винрейт 25.5% (14W / 40L, PnL: -34.14$) в бэктесте: высокий риск ловли падающего ножа',
    winRate: 25.5
  },
  '💀 СЛИВ МОНЕТЫ (SAR Reversal at Peak)': {
    until: Date.now() + 365 * 24 * 3600 * 1000,
    reason: 'Исторический винрейт 27.1% (13W / 35L, PnL: -6.96$) в бэктесте: высокий риск шорта в сильный бычий импульс',
    winRate: 27.1
  }
};

/**
 * Минимальное количество закрытых сделок по конкретному паттерну для статистической оценки и блокировки.
 * Порог 10 сделок в окне последних 200 сделок исключает случайные блокировки на единичных сделках (N=1..3)
 * и при этом надёжно блокирует системно убыточные паттерны.
 */
export const MIN_TRADES_FOR_PATTERN_STATISTICS = 10;

export function updatePatternBlacklistFromStats(
  closedTrades: Array<any>
): void {
  const now = Date.now();
  for (const pat of Object.keys(blacklistedPatternsMap)) {
    if (blacklistedPatternsMap[pat].until < now) {
      delete blacklistedPatternsMap[pat];
      console.log(`[PATTERN ENGINE] Снята блокировка с паттерна "${pat}".`);
    }
  }

  if (!Array.isArray(closedTrades) || closedTrades.length === 0) return;

  const patternStats: Record<string, { wins: number; total: number; netPnl: number }> = {};
  const validClosed = closedTrades.filter(t => t && !t.gapAffected && (t.status === 'CLOSED' || t.status === 'closed' || t.closedAt || t.closeTime));
  // Анализируем выборку до 200 последних закрытых сделок, чтобы дать достаточный объем выборки для каждого из 8-9 паттернов
  const recent = validClosed.slice(-200);
  
  for (const t of recent) {
    const pName = extractPatternFromTrade(t);
    if (!pName || isPatternProtected(pName)) continue;
    if (!patternStats[pName]) patternStats[pName] = { wins: 0, total: 0, netPnl: 0 };
    patternStats[pName].total += 1;
    const pnl = Number(t.pnl !== undefined ? t.pnl : (t.pnlPercent || t.realizedPnl || 0));
    patternStats[pName].netPnl += pnl;
    if (pnl > 0 || t.outcome === 1 || t.outcome === 'WIN') {
      patternStats[pName].wins += 1;
    }
  }

  for (const [pName, stats] of Object.entries(patternStats)) {
    if (isPatternProtected(pName)) continue;
    if (stats.total >= MIN_TRADES_FOR_PATTERN_STATISTICS) {
      const winRate = (stats.wins / stats.total) * 100;
      if (winRate < 45 || stats.netPnl < -1.5) {
        blacklistedPatternsMap[pName] = {
          until: now + 24 * 3600 * 1000,
          reason: `Винрейт ${winRate.toFixed(1)}% < 45% (PnL: ${stats.netPnl.toFixed(2)}$) за последние ${stats.total} сделок`,
          winRate: Number(winRate.toFixed(1))
        };
        console.warn(`[PATTERN ENGINE] ⚠️ Паттерн "${pName}" заблокирован из-за низкого винрейта (${winRate.toFixed(1)}%, PnL: ${stats.netPnl.toFixed(2)}$)`);
      }
    }
  }
}

export function isPatternBlacklisted(patternName: string): { blacklisted: boolean; reason?: string } {
  if (!patternName || patternName.length < 3) return { blacklisted: false };
  if (isPatternProtected(patternName)) return { blacklisted: false };
  const target = patternName.toLowerCase().trim();
  const now = Date.now();

  for (const [pat, entry] of Object.entries(blacklistedPatternsMap)) {
    if (entry.until > now) {
      const pKey = pat.toLowerCase().trim();
      // Точное совпадение
      if (pKey === target) {
        return { blacklisted: true, reason: entry.reason };
      }
      // Если строка содержит полное название заблокированного паттерна
      if (target.includes(pKey)) {
        return { blacklisted: true, reason: entry.reason };
      }
      // Сравнение нормализованных сигнатур
      const cleanPat = pKey.replace(/[^\w\sа-яё]/gi, '').trim().replace(/\s+/g, ' ');
      const cleanTarget = target.replace(/[^\w\sа-яё]/gi, '').trim().replace(/\s+/g, ' ');
      if (cleanPat === cleanTarget || cleanTarget.includes(cleanPat)) {
        return { blacklisted: true, reason: entry.reason };
      }
      // Проверка специфических ключевых фраз убыточных неструктурированных SAR паттернов
      if ((target.includes('пролив') && pKey.includes('sar bottom reversal')) || 
          (target.includes('слив монеты') && pKey.includes('sar reversal at peak')) || 
          (target.includes('sar bottom reversal') && pKey.includes('bottom')) || 
          (target.includes('sar reversal at peak') && pKey.includes('peak'))) {
        return { blacklisted: true, reason: entry.reason };
      }
    }
  }
  return { blacklisted: false };
}

export function getBlacklistedPatterns(): Record<string, BlacklistedPatternInfo> {
  return { ...blacklistedPatternsMap };
}


/**
 * Фильтрация сигналов по правилам риск-менеджмента (volume < $50,000, просадки и т.д.)
 */
export function filterValidSignals(
  signals: SignalData[],
  minVolumeUsdt: number = 50000
): SignalData[] {
  return signals.filter(s => {
    if (s.volume24h && s.volume24h < minVolumeUsdt && Math.abs(s.change24h || 0) < 15) {
      return false;
    }
    return true;
  });
}
