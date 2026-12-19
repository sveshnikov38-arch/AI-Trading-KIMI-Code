import fs from 'fs';
import path from 'path';
import { atomicWriteJson } from '../atomicDbSaver.ts';
import { safeJsonParse } from '../utils/jsonRepair.ts';
import { evaluateClusterConcentration } from './riskRewardGuard.ts';

export const REAL_EQUITY_STALE_MS = 90_000;
export const REAL_RISK_COST_BUFFER_FRAC = 0.002; // 0.20% round-trip cost reserve
export const REAL_MIN_NOTIONAL_USD = 5.0;

export interface RealRiskConfig {
  enabled: boolean;
  startingDepositUsd: number;
  maxDrawdownPct: number;
  perTradeRiskPct: number;
}

export interface RearmHistoryEntry {
  timestamp: number;
  equity: number | null;
  previousHwm: number;
  previousReason: string | null;
}

export interface RealRiskState {
  hwm: number;
  equity: number | null;
  equityUpdatedAt: number | null;
  locked: boolean;
  lockedAt: number | null;
  reason: string | null;
  lastRearmedAt: number | null;
  rearmCount: number;
  rearmHistory: RearmHistoryEntry[];
}

export type RealRiskPersistenceStatus = 'NOT_PERSISTED' | 'HEALTHY' | 'DEGRADED';

export interface RealRiskPersistenceHealth {
  status: RealRiskPersistenceStatus;
  durable: boolean;
  stateFilePath: string;
  explicitStatePathConfigured: boolean;
  externalDurableStorageConfigured: boolean;
  externalDurableStorageRequired: boolean;
  lastPersistSuccessAt: number | null;
  lastPersistErrorAt: number | null;
  lastPersistError: string | null;
}

export interface RealRiskUpdateResult {
  tripped: boolean;
  drawdownPct: number;
  persistenceHealthy: boolean;
  state: RealRiskState;
}

export interface RealRiskGateDecision {
  allowed: boolean;
  reason?: string;
}

export interface RealTradeSizingParams {
  marginUsd: number;
  leverage: number;
  slDistFrac: number;
  openRealTrades: any[];
  minNotionalUsd?: number;
  nowTs?: number;
  side?: string;
  signalFamily?: string;
  maxClusterRiskPct?: number;
}

export interface RealTradeSizingResult {
  approved: boolean;
  reason?: string;
  cappedMarginUsd: number;
  cappedNotionalUsd: number;
  maxNotionalUsd: number;
  openRiskUsd: number;
  remainingTotalBudgetUsd: number;
  remainingAggregateBudgetUsd: number;
  perTradeRiskBudgetUsd: number;
  estimatedRiskUsd: number;
  clusterRiskPct?: number;
  maxClusterRiskPct?: number;
}

export function resolveRealRiskConfig(settings: any = {}): RealRiskConfig {
  const s = settings || {};
  const enabled = s.realRiskGuardEnabled !== undefined ? Boolean(s.realRiskGuardEnabled) : true;
  const rawDeposit = Number(s.realStartingDepositUsd);
  const startingDepositUsd = Number.isFinite(rawDeposit) && rawDeposit > 0 ? rawDeposit : 150;
  const rawMaxDd = Number(s.realMaxDrawdownPct);
  const maxDrawdownPct = Number.isFinite(rawMaxDd) && rawMaxDd > 0 ? rawMaxDd : 3;
  const rawPerTrade = Number(s.realPerTradeRiskPct);
  const perTradeRiskPct = Number.isFinite(rawPerTrade) && rawPerTrade > 0 ? rawPerTrade : 0.75;
  return {
    enabled,
    startingDepositUsd,
    maxDrawdownPct,
    perTradeRiskPct
  };
}

/**
 * Conservative admission/risk predicate only. It does not prove that an exchange fill exists.
 * PENDING_OPEN and OPEN_UNKNOWN remain outside the ordinary exit engine until reconciliation.
 */
export function hasOpenOrUnresolvedRealExposure(trade: any): boolean {
  if (!trade || !trade.isReal) return false;
  const status = String(trade.status || '').trim().toUpperCase();
  return status === 'OPEN' || status === 'OPEN_UNKNOWN' || status === 'PENDING_OPEN';
}

export function computeTradeRiskUsd(trade: any): number {
  if (!hasOpenOrUnresolvedRealExposure(trade)) return 0;
  const margin = Number(trade.margin ?? trade.amount ?? 0);
  if (!Number.isFinite(margin) || margin <= 0) return 0;
  const lev = Math.max(1, Number(trade.leverage || 1));
  const notional = margin * lev;

  const entryPrice = Number(trade.entryPrice || 0);
  const stopLoss = Number(trade.stopLoss || 0);
  let slDistFrac = 0.03; // conservative fallback if SL missing

  if (entryPrice > 0 && stopLoss > 0) {
    const side = String(trade.side || 'LONG').toUpperCase();
    if (side === 'SHORT') {
      slDistFrac = stopLoss > entryPrice ? (stopLoss - entryPrice) / entryPrice : 0;
    } else {
      slDistFrac = stopLoss < entryPrice ? (entryPrice - stopLoss) / entryPrice : 0;
    }
  }

  return Number((notional * (slDistFrac + REAL_RISK_COST_BUFFER_FRAC)).toFixed(4));
}

export function computeOpenRealRiskUsd(openTrades: any[]): number {
  if (!Array.isArray(openTrades) || openTrades.length === 0) return 0;
  let sum = 0;
  for (const t of openTrades) {
    sum += computeTradeRiskUsd(t);
  }
  return Number(sum.toFixed(4));
}

export function computeSymbolMinNotionalUsd(
  market: any,
  price: number,
  exchange?: string,
  defaultMinNotionalUsd: number = REAL_MIN_NOTIONAL_USD
): number {
  const safeDefault = Number.isFinite(defaultMinNotionalUsd) && defaultMinNotionalUsd > 0
    ? defaultMinNotionalUsd
    : REAL_MIN_NOTIONAL_USD;
  if (!market || typeof market !== 'object') return safeDefault;

  const exNorm = String(exchange || '').toLowerCase();
  const rawContractSize = Number(market.contractSize);
  const contractSize = exNorm !== 'weex' && Number.isFinite(rawContractSize) && rawContractSize > 0
    ? rawContractSize
    : 1;

  const minAmount = Number(market?.limits?.amount?.min);
  const minFromAmount = (Number.isFinite(minAmount) && minAmount > 0 && Number.isFinite(price) && price > 0)
    ? minAmount * price * contractSize
    : 0;

  const minCost = Number(market?.limits?.cost?.min);
  const minFromCost = (Number.isFinite(minCost) && minCost > 0) ? minCost : 0;

  return Number(Math.max(safeDefault, minFromAmount, minFromCost).toFixed(4));
}

export function normalizeSymbolKey(sym: string): string {
  return String(sym || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .replace(/USDTUSDT$/, 'USDT');
}

export function computeRealEquityUsd(params: {
  balance: any;
  openRealTrades?: any[];
  realPositions?: any[];
  wsTickers?: Record<string, any>;
  globalCcxtTickers?: Record<string, any>;
  includeUnrealizedPnl?: boolean;
}): { walletBalanceUsd: number; unrealizedPnlUsd: number; equityUsd: number; source: 'wallet_only' | 'exchange_balance_info' | 'exchange_positions' | 'ticker_mark' } {
  const balance = params.balance;
  const walletBalanceUsd = Number(balance?.USDT?.total ?? balance?.total?.USDT ?? 0) || 0;
  if (params.includeUnrealizedPnl === false) {
    return {
      walletBalanceUsd,
      unrealizedPnlUsd: 0,
      equityUsd: Number(Math.max(0, walletBalanceUsd).toFixed(4)),
      source: 'wallet_only'
    };
  }

  // 1. Check WEEX raw balance.info array/dict (`unrealizePnl` / `unrealizedPnl`)
  const infoList = Array.isArray(balance?.info)
    ? balance.info
    : (Array.isArray(balance?.info?.balances) ? balance.info.balances : (balance?.info && typeof balance.info === 'object' ? [balance.info] : []));
  const usdtInfo = infoList.find((item: any) => {
    const asset = String(item?.asset ?? item?.coinName ?? item?.currency ?? 'USDT').toUpperCase();
    return asset === 'USDT';
  });
  const rawInfoUnrealized = Number(usdtInfo?.unrealizePnl ?? usdtInfo?.unrealizedPnl ?? NaN);
  const realExposureTrades = Array.isArray(params.openRealTrades)
    ? params.openRealTrades.filter(hasOpenOrUnresolvedRealExposure)
    : [];
  // Only confirmed OPEN trades may be marked to market. Unknown entry outcomes affect
  // admission/risk decisions, but must never create estimated PnL presented as fact.
  const openRealTrades = realExposureTrades.filter(t => t.status === 'OPEN');

  if (Number.isFinite(rawInfoUnrealized) && (Math.abs(rawInfoUnrealized) > 0 || realExposureTrades.length === 0)) {
    return {
      walletBalanceUsd,
      unrealizedPnlUsd: Number(rawInfoUnrealized.toFixed(4)),
      equityUsd: Number(Math.max(0, walletBalanceUsd + rawInfoUnrealized).toFixed(4)),
      source: 'exchange_balance_info'
    };
  }

  // 2. Check cached/fetched exchange positions unrealizedPnl if available
  const positions = Array.isArray(params.realPositions) ? params.realPositions : [];
  if (positions.length > 0) {
    let posUnrealized = 0;
    let hasAnyPosPnl = false;
    for (const p of positions) {
      if (!p || !(Number(p.contracts || 0) > 0)) continue;
      const u = Number(p.unrealizedPnl ?? p.info?.unrealizePnl ?? NaN);
      if (Number.isFinite(u)) {
        posUnrealized += u;
        hasAnyPosPnl = true;
      }
    }
    if (hasAnyPosPnl && (Math.abs(posUnrealized) > 0 || realExposureTrades.length === 0)) {
      return {
        walletBalanceUsd,
        unrealizedPnlUsd: Number(posUnrealized.toFixed(4)),
        equityUsd: Number(Math.max(0, walletBalanceUsd + posUnrealized).toFixed(4)),
        source: 'exchange_positions'
      };
    }
  }

  // 3. Fallback mark-to-market from open real trades and cached tickers (zero extra HTTP)
  if (openRealTrades.length > 0) {
    let markUnrealized = 0;
    const findPrice = (sym: string): number => {
      const target = normalizeSymbolKey(sym);
      const sources = [
        ...(params.wsTickers ? Object.values(params.wsTickers) : []),
        ...(params.globalCcxtTickers ? Object.values(params.globalCcxtTickers) : [])
      ];
      for (const map of sources) {
        if (!map || typeof map !== 'object') continue;
        const direct = (map as any)[sym] || (map as any)[target];
        if (direct && Number(direct.last || direct.close || 0) > 0) {
          return Number(direct.last || direct.close);
        }
        for (const k of Object.keys(map)) {
          if (normalizeSymbolKey(k) === target) {
            const tick = (map as any)[k];
            if (tick && Number(tick.last || tick.close || 0) > 0) {
              return Number(tick.last || tick.close);
            }
          }
        }
      }
      return 0;
    };

    for (const t of openRealTrades) {
      const entry = Number(t.entryPrice || 0);
      const margin = Number(t.margin ?? t.amount ?? 0);
      const lev = Math.max(1, Number(t.leverage || 1));
      if (entry <= 0 || margin <= 0) continue;
      const mark = findPrice(t.symbol) || Number(t.currentPrice || 0);
      if (!(mark > 0)) continue;
      const isShort = String(t.side || 'LONG').toUpperCase() === 'SHORT';
      const diffFrac = isShort ? (entry - mark) / entry : (mark - entry) / entry;
      markUnrealized += diffFrac * margin * lev;
    }

    if (Math.abs(markUnrealized) > 0) {
      return {
        walletBalanceUsd,
        unrealizedPnlUsd: Number(markUnrealized.toFixed(4)),
        equityUsd: Number(Math.max(0, walletBalanceUsd + markUnrealized).toFixed(4)),
        source: 'ticker_mark'
      };
    }
  }

  return {
    walletBalanceUsd,
    unrealizedPnlUsd: 0,
    equityUsd: Number(Math.max(0, walletBalanceUsd).toFixed(4)),
    source: 'wallet_only'
  };
}

export class RealRiskGuard {
  private stateFilePath: string;
  private getSettings: () => any;
  private state: RealRiskState;
  private isRealTradingEnabled: () => boolean;
  private persistenceWriter?: (filePath: string, state: RealRiskState) => void;
  private explicitStatePathConfigured: boolean;
  private persistenceHealth: RealRiskPersistenceHealth;

  constructor(options: {
    stateFilePath?: string;
    getSettings?: () => any;
    realTradingEnabled?: () => boolean;
    persistenceWriter?: (filePath: string, state: RealRiskState) => void;
  } = {}) {
    const envStatePath = String(process.env.REAL_RISK_STATE_PATH || '').trim();
    this.explicitStatePathConfigured = Boolean(options.stateFilePath || envStatePath);
    this.stateFilePath = path.resolve(options.stateFilePath || envStatePath || path.join(process.cwd(), 'data', 'real_risk_state.json'));
    this.getSettings = options.getSettings || (() => ({}));
    this.isRealTradingEnabled = options.realTradingEnabled || (() => process.env.ENABLE_REAL_TRADING === 'true');
    this.persistenceWriter = options.persistenceWriter;
    this.persistenceHealth = {
      status: 'NOT_PERSISTED',
      durable: false,
      stateFilePath: this.stateFilePath,
      explicitStatePathConfigured: this.explicitStatePathConfigured,
      externalDurableStorageConfigured: false,
      externalDurableStorageRequired: false,
      lastPersistSuccessAt: null,
      lastPersistErrorAt: null,
      lastPersistError: null
    };
    this.state = this.loadStateFromDisk();
    this.refreshPersistenceStorageRequirements();
  }

  private getConfig(): RealRiskConfig {
    return resolveRealRiskConfig(this.getSettings());
  }

  private hasConfirmedExternalDurableStorage(): boolean {
    // The process cannot prove mount durability from a pathname alone. REAL mode
    // therefore requires both an explicit path and an explicit operator confirmation.
    return this.explicitStatePathConfigured && process.env.REAL_RISK_DURABLE_STORAGE_CONFIRMED === '1';
  }

  private refreshPersistenceStorageRequirements(): void {
    const required = this.isRealTradingEnabled();
    const configured = this.hasConfirmedExternalDurableStorage();
    this.persistenceHealth.externalDurableStorageRequired = required;
    this.persistenceHealth.externalDurableStorageConfigured = configured;
    this.persistenceHealth.durable = this.persistenceHealth.status === 'HEALTHY' && (!required || configured);
  }

  private markPersistenceSuccess(timestamp: number = Date.now()): void {
    this.persistenceHealth.status = 'HEALTHY';
    this.persistenceHealth.lastPersistSuccessAt = timestamp;
    this.refreshPersistenceStorageRequirements();
  }

  private markPersistenceFailure(error: unknown): void {
    this.persistenceHealth.status = 'DEGRADED';
    this.persistenceHealth.lastPersistErrorAt = Date.now();
    this.persistenceHealth.lastPersistError = error instanceof Error ? error.message : String(error);
    this.persistenceHealth.durable = false;
    console.warn('[REAL RISK GUARD] Durable persistence failed; new REAL entries are fail-closed:', this.persistenceHealth.lastPersistError);
  }

  private loadStateFromDisk(): RealRiskState {
    const cfg = this.getConfig();
    const fallback: RealRiskState = {
      hwm: cfg.startingDepositUsd,
      equity: null,
      equityUpdatedAt: null,
      locked: false,
      lockedAt: null,
      reason: null,
      lastRearmedAt: null,
      rearmCount: 0,
      rearmHistory: []
    };

    try {
      if (!fs.existsSync(this.stateFilePath)) {
        return fallback;
      }
      const raw = fs.readFileSync(this.stateFilePath, 'utf-8');
      const parsed = safeJsonParse(raw, null) as Partial<RealRiskState> | null;
      if (!parsed || typeof parsed !== 'object') {
        this.markPersistenceFailure(new Error('REAL_RISK_STATE_INVALID_JSON'));
        return fallback;
      }
      const hasRearmed = typeof parsed.lastRearmedAt === 'number' && parsed.lastRearmedAt > 0;
      const loadedHwm = typeof parsed.hwm === 'number' && Number.isFinite(parsed.hwm) && parsed.hwm > 0
        ? parsed.hwm
        : cfg.startingDepositUsd;
      const loadedHistory = Array.isArray(parsed.rearmHistory)
        ? parsed.rearmHistory.filter((h: any) => h && typeof h.timestamp === 'number').slice(-20)
        : [];
      const loadedRearmCount = typeof parsed.rearmCount === 'number' && Number.isFinite(parsed.rearmCount)
        ? Math.max(0, Math.floor(parsed.rearmCount))
        : loadedHistory.length;
      const loaded: RealRiskState = {
        hwm: hasRearmed ? loadedHwm : Math.max(loadedHwm, cfg.startingDepositUsd),
        equity: typeof parsed.equity === 'number' && Number.isFinite(parsed.equity) ? parsed.equity : null,
        equityUpdatedAt: typeof parsed.equityUpdatedAt === 'number' && Number.isFinite(parsed.equityUpdatedAt) ? parsed.equityUpdatedAt : null,
        locked: Boolean(parsed.locked),
        lockedAt: typeof parsed.lockedAt === 'number' ? parsed.lockedAt : null,
        reason: typeof parsed.reason === 'string' ? parsed.reason : null,
        lastRearmedAt: typeof parsed.lastRearmedAt === 'number' ? parsed.lastRearmedAt : null,
        rearmCount: loadedRearmCount,
        rearmHistory: loadedHistory
      };
      this.markPersistenceSuccess(fs.statSync(this.stateFilePath).mtimeMs);
      return loaded;
    } catch (error) {
      this.markPersistenceFailure(error);
      return fallback;
    }
  }

  private persistState(): boolean {
    try {
      const dir = path.dirname(this.stateFilePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      if (this.persistenceWriter) {
        this.persistenceWriter(this.stateFilePath, this.getState());
      } else {
        const written = atomicWriteJson(this.stateFilePath, { ...this.state, rearmHistory: [...this.state.rearmHistory] });
        if (!written) throw new Error('REAL_RISK_STATE_ATOMIC_WRITE_FAILED');
        const readBack = safeJsonParse(fs.readFileSync(this.stateFilePath, 'utf8'), null) as Partial<RealRiskState> | null;
        const verified = readBack
          && readBack.hwm === this.state.hwm
          && readBack.equity === this.state.equity
          && readBack.equityUpdatedAt === this.state.equityUpdatedAt
          && readBack.locked === this.state.locked
          && readBack.lockedAt === this.state.lockedAt
          && readBack.reason === this.state.reason
          && readBack.lastRearmedAt === this.state.lastRearmedAt
          && readBack.rearmCount === this.state.rearmCount
          && JSON.stringify(readBack.rearmHistory || []) === JSON.stringify(this.state.rearmHistory);
        if (!verified) throw new Error('REAL_RISK_STATE_READ_BACK_VERIFICATION_FAILED');
      }
      this.markPersistenceSuccess();
      return true;
    } catch (error) {
      this.markPersistenceFailure(error);
      return false;
    }
  }

  public getState(): RealRiskState {
    return {
      ...this.state,
      rearmHistory: Array.isArray(this.state.rearmHistory) ? [...this.state.rearmHistory] : []
    };
  }

  public isLocked(): boolean {
    const cfg = this.getConfig();
    if (!cfg.enabled) return false;
    this.refreshPersistenceStorageRequirements();
    const persistenceBlocksReal = this.isRealTradingEnabled() && !this.persistenceHealth.durable;
    return this.state.locked || persistenceBlocksReal;
  }

  public getDrawdownPct(): number {
    if (this.state.equity === null || this.state.hwm <= 0) return 0;
    return Number(Math.max(0, ((this.state.hwm - this.state.equity) / this.state.hwm) * 100).toFixed(4));
  }

  public getCumulativeDrawdownFromDepositPct(): number {
    const cfg = this.getConfig();
    if (this.state.equity === null || cfg.startingDepositUsd <= 0) return 0;
    return Number(Math.max(0, ((cfg.startingDepositUsd - this.state.equity) / cfg.startingDepositUsd) * 100).toFixed(4));
  }

  public updateEquity(equityUsd: number, nowTs: number = Date.now()): RealRiskUpdateResult {
    const cfg = this.getConfig();
    if (!Number.isFinite(equityUsd) || equityUsd < 0) {
      return {
        tripped: false,
        drawdownPct: this.getDrawdownPct(),
        persistenceHealthy: this.persistenceHealth.durable,
        state: this.getState()
      };
    }

    const baseFloor = this.state.lastRearmedAt ? 0 : cfg.startingDepositUsd;
    const prevHwm = this.state.hwm > 0 ? this.state.hwm : cfg.startingDepositUsd;
    this.state.hwm = Math.max(prevHwm, baseFloor, equityUsd);
    this.state.equity = Number(equityUsd.toFixed(4));
    this.state.equityUpdatedAt = nowTs;

    const ddPct = this.state.hwm > 0
      ? Math.max(0, ((this.state.hwm - this.state.equity) / this.state.hwm) * 100)
      : 0;

    let tripped = false;
    if (cfg.enabled && !this.state.locked && ddPct >= cfg.maxDrawdownPct) {
      this.state.locked = true;
      this.state.lockedAt = nowTs;
      this.state.reason = `Real equity drawdown ${ddPct.toFixed(2)}% reached limit ${cfg.maxDrawdownPct}% (equity=$${this.state.equity.toFixed(2)}, HWM=$${this.state.hwm.toFixed(2)})`;
      tripped = true;
    }

    this.persistState();
    return {
      // A persistence failure must also trip the caller's REAL circuit breaker:
      // an in-memory-only lock/HWM is not sufficient after a process restart.
      tripped: tripped || !this.persistenceHealth.durable,
      drawdownPct: Number(ddPct.toFixed(4)),
      persistenceHealthy: this.persistenceHealth.durable,
      state: this.getState()
    };
  }

  public canOpenRealEntry(nowTs: number = Date.now()): RealRiskGateDecision {
    const cfg = this.getConfig();
    if (!cfg.enabled) {
      return { allowed: true };
    }
    if (this.state.locked) {
      return { allowed: false, reason: 'real_guard_locked' };
    }
    this.refreshPersistenceStorageRequirements();
    if (this.isRealTradingEnabled() && !this.persistenceHealth.externalDurableStorageConfigured) {
      return { allowed: false, reason: 'real_guard_external_durable_storage_required' };
    }
    if (this.persistenceHealth.status === 'DEGRADED') {
      return { allowed: false, reason: 'real_guard_persistence_failed' };
    }
    if (this.isRealTradingEnabled() && this.persistenceHealth.status !== 'HEALTHY') {
      return { allowed: false, reason: 'real_guard_persistence_unconfirmed' };
    }
    if (this.state.equity === null || this.state.equityUpdatedAt === null) {
      return { allowed: false, reason: 'real_guard_stale_equity' };
    }
    if ((nowTs - this.state.equityUpdatedAt) > REAL_EQUITY_STALE_MS) {
      return { allowed: false, reason: 'real_guard_stale_equity' };
    }
    return { allowed: true };
  }

  public sizeAndApproveRealTrade(params: RealTradeSizingParams): RealTradeSizingResult {
    const nowTs = params.nowTs ?? Date.now();
    const cfg = this.getConfig();
    const minNotionalUsd = params.minNotionalUsd ?? REAL_MIN_NOTIONAL_USD;
    const leverage = Math.max(1, Number(params.leverage || 1));
    const desiredMarginUsd = Math.max(0, Number(params.marginUsd || 0));
    const openRiskUsd = computeOpenRealRiskUsd(params.openRealTrades);

    const gate = this.canOpenRealEntry(nowTs);
    if (!gate.allowed) {
      return {
        approved: false,
        reason: gate.reason,
        cappedMarginUsd: 0,
        cappedNotionalUsd: 0,
        maxNotionalUsd: 0,
        openRiskUsd,
        remainingTotalBudgetUsd: 0,
        remainingAggregateBudgetUsd: 0,
        perTradeRiskBudgetUsd: 0,
        estimatedRiskUsd: 0
      };
    }

    if (!cfg.enabled) {
      const notional = desiredMarginUsd * leverage;
      const riskPerDollar = Math.max(REAL_RISK_COST_BUFFER_FRAC, Math.max(0, params.slDistFrac || 0.03) + REAL_RISK_COST_BUFFER_FRAC);
      return {
        approved: notional >= minNotionalUsd,
        reason: notional >= minNotionalUsd ? undefined : 'real_guard_below_min_notional',
        cappedMarginUsd: Number(desiredMarginUsd.toFixed(2)),
        cappedNotionalUsd: Number(notional.toFixed(2)),
        maxNotionalUsd: Number(notional.toFixed(2)),
        openRiskUsd,
        remainingTotalBudgetUsd: Infinity,
        remainingAggregateBudgetUsd: Infinity,
        perTradeRiskBudgetUsd: Infinity,
        estimatedRiskUsd: Number((notional * riskPerDollar).toFixed(4))
      };
    }

    const equity = this.state.equity ?? cfg.startingDepositUsd;
    const hwm = Math.max(this.state.hwm, equity);
    const currentDdUsd = Math.max(0, hwm - equity);
    const maxDdUsd = (cfg.maxDrawdownPct / 100) * hwm;
    const remainingTotalBudgetUsd = Math.max(0, maxDdUsd - currentDdUsd);
    const remainingAggregateBudgetUsd = Math.max(0, remainingTotalBudgetUsd - openRiskUsd);
    const perTradeRiskBudgetUsd = (cfg.perTradeRiskPct / 100) * equity;
    const allowedTradeRiskUsd = Math.min(perTradeRiskBudgetUsd, remainingAggregateBudgetUsd);

    const effectiveSlFrac = Number.isFinite(params.slDistFrac) && params.slDistFrac >= 0
      ? params.slDistFrac
      : 0.03;
    const riskPerNotionalDollar = Math.max(REAL_RISK_COST_BUFFER_FRAC, effectiveSlFrac + REAL_RISK_COST_BUFFER_FRAC);
    const maxNotionalUsd = allowedTradeRiskUsd / riskPerNotionalDollar;
    const desiredNotionalUsd = desiredMarginUsd * leverage;
    const cappedNotionalUsd = Math.min(desiredNotionalUsd, maxNotionalUsd);
    const cappedMarginUsd = Number((cappedNotionalUsd / leverage).toFixed(2));
    const estimatedRiskUsd = Number((cappedNotionalUsd * riskPerNotionalDollar).toFixed(4));
    const concentration = evaluateClusterConcentration({
      side: params.side,
      signalFamily: params.signalFamily,
      openRealTrades: params.openRealTrades,
      additionalRiskUsd: estimatedRiskUsd,
      equityUsd: equity,
      maxClusterRiskPct: params.maxClusterRiskPct
    });
    if (!concentration.approved) {
      return {
        approved: false,
        reason: concentration.reason,
        cappedMarginUsd: 0,
        cappedNotionalUsd: 0,
        maxNotionalUsd: Number(maxNotionalUsd.toFixed(2)),
        openRiskUsd,
        remainingTotalBudgetUsd: Number(remainingTotalBudgetUsd.toFixed(4)),
        remainingAggregateBudgetUsd: Number(remainingAggregateBudgetUsd.toFixed(4)),
        perTradeRiskBudgetUsd: Number(perTradeRiskBudgetUsd.toFixed(4)),
        estimatedRiskUsd: 0,
        clusterRiskPct: concentration.clusterRiskPct,
        maxClusterRiskPct: concentration.maxClusterRiskPct
      };
    }

    if (remainingAggregateBudgetUsd <= 0.0001) {
      return {
        approved: false,
        reason: 'real_guard_open_risk_exhausted',
        cappedMarginUsd: 0,
        cappedNotionalUsd: 0,
        maxNotionalUsd: 0,
        openRiskUsd,
        remainingTotalBudgetUsd: Number(remainingTotalBudgetUsd.toFixed(4)),
        remainingAggregateBudgetUsd: 0,
        perTradeRiskBudgetUsd: Number(perTradeRiskBudgetUsd.toFixed(4)),
        estimatedRiskUsd: 0
      };
    }

    if (cappedNotionalUsd < minNotionalUsd) {
      const exceededByExchangeMin = minNotionalUsd > REAL_MIN_NOTIONAL_USD && maxNotionalUsd >= REAL_MIN_NOTIONAL_USD;
      return {
        approved: false,
        reason: exceededByExchangeMin ? 'real_guard_exchange_min_exceeds_cap' : 'real_guard_below_min_notional',
        cappedMarginUsd,
        cappedNotionalUsd: Number(cappedNotionalUsd.toFixed(2)),
        maxNotionalUsd: Number(maxNotionalUsd.toFixed(2)),
        openRiskUsd,
        remainingTotalBudgetUsd: Number(remainingTotalBudgetUsd.toFixed(4)),
        remainingAggregateBudgetUsd: Number(remainingAggregateBudgetUsd.toFixed(4)),
        perTradeRiskBudgetUsd: Number(perTradeRiskBudgetUsd.toFixed(4)),
        estimatedRiskUsd
      };
    }

    return {
      approved: true,
      cappedMarginUsd,
      cappedNotionalUsd: Number(cappedNotionalUsd.toFixed(2)),
      maxNotionalUsd: Number(maxNotionalUsd.toFixed(2)),
      openRiskUsd,
      remainingTotalBudgetUsd: Number(remainingTotalBudgetUsd.toFixed(4)),
      remainingAggregateBudgetUsd: Number(remainingAggregateBudgetUsd.toFixed(4)),
      perTradeRiskBudgetUsd: Number(perTradeRiskBudgetUsd.toFixed(4)),
      estimatedRiskUsd,
      clusterRiskPct: concentration.clusterRiskPct,
      maxClusterRiskPct: concentration.maxClusterRiskPct
    };
  }

  public rearm(confirmToken: string, nowTs: number = Date.now()): { ok: boolean; error?: string; state: RealRiskState } {
    if (confirmToken !== 'REARM') {
      return { ok: false, error: 'Confirmation required: body.confirm must equal "REARM"', state: this.getState() };
    }
    const previousState = this.getState();
    const cfg = this.getConfig();
    const baseEquity = (this.state.equity !== null && this.state.equity > 0)
      ? this.state.equity
      : cfg.startingDepositUsd;

    const historyEntry: RearmHistoryEntry = {
      timestamp: nowTs,
      equity: this.state.equity,
      previousHwm: this.state.hwm,
      previousReason: this.state.reason
    };
    const nextHistory = [...(Array.isArray(this.state.rearmHistory) ? this.state.rearmHistory : []), historyEntry].slice(-20);

    this.state.locked = false;
    this.state.lockedAt = null;
    this.state.reason = null;
    this.state.hwm = baseEquity;
    this.state.lastRearmedAt = nowTs;
    this.state.rearmCount = (typeof this.state.rearmCount === 'number' ? this.state.rearmCount : 0) + 1;
    this.state.rearmHistory = nextHistory;
    if (!this.persistState()) {
      this.state = previousState;
      return { ok: false, error: 'real_guard_persistence_failed', state: this.getState() };
    }

    return { ok: true, state: this.getState() };
  }

  public getHealthSnapshot(openRealTrades: any[] = [], nowTs: number = Date.now()) {
    const cfg = this.getConfig();
    this.refreshPersistenceStorageRequirements();
    const equityAgeSec = this.state.equityUpdatedAt !== null
      ? Math.max(0, Math.round((nowTs - this.state.equityUpdatedAt) / 1000))
      : null;
    return {
      enabled: cfg.enabled,
      startingDepositUsd: cfg.startingDepositUsd,
      maxDrawdownPct: cfg.maxDrawdownPct,
      perTradeRiskPct: cfg.perTradeRiskPct,
      hwm: this.state.hwm,
      equity: this.state.equity,
      equityUpdatedAt: this.state.equityUpdatedAt,
      equityAgeSec,
      drawdownPct: this.getDrawdownPct(),
      cumulativeDrawdownFromDepositPct: this.getCumulativeDrawdownFromDepositPct(),
      locked: this.state.locked,
      lockedAt: this.state.lockedAt,
      reason: this.state.reason,
      lastRearmedAt: this.state.lastRearmedAt,
      rearmCount: this.state.rearmCount,
      rearmHistory: [...(Array.isArray(this.state.rearmHistory) ? this.state.rearmHistory : [])],
      openRiskUsd: computeOpenRealRiskUsd(openRealTrades),
      persistence: { ...this.persistenceHealth }
    };
  }
}
