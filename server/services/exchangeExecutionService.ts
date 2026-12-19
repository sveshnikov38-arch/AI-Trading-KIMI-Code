import { logStructured } from '../utils/logger.ts';
import { type RealTradeEngineDependencies, type RealCloseOptions, executeWithRetry as engineExecuteWithRetry, getAllConfiguredExchangeAccounts as engineGetAllConfiguredExchangeAccounts, executeRealOpenOnExchange as engineExecuteRealOpenOnExchange, setRealTradeSlTpOnExchange as engineSetRealTradeSlTpOnExchange, cancelAllOrdersAndTriggers as engineCancelAllOrdersAndTriggers, executeRealPartialCloseOnExchange as engineExecuteRealPartialCloseOnExchange, executeRealCloseOnExchange as engineExecuteRealCloseOnExchange, getCcxtClient as engineGetCcxtClient, getCcxtClientConstructionCount as engineGetCcxtClientConstructionCount, type RealTradeExecutionResult } from './realTradeEngine.ts';

export interface ExchangeExecutionServiceDependencies {
  isRealTradingAllowed: () => boolean;
  getGlobalSettings: () => any;
  saveSettings?: () => Promise<void> | void;
  autopilotFailedSymbols: Set<string>;
  isWeexApiSupported: (symbol: string) => boolean;
  formatFuturesSymbol: (symbol: string, exchange?: string) => string;
  enrichExchangeError: (err: any) => string;
  onTradePermissionDenied?: (symbol: string, errMsg: string) => Promise<void> | void;
}

export type ExchangePingConnectionStatus = 'NOT_CONFIGURED' | 'NEVER_MEASURED' | 'HEALTHY' | 'FAILED';

export interface ExchangePingHealth {
  status: ExchangePingConnectionStatus;
  configured: boolean;
  currentPingMs: number | null;
  lastAttemptAt: number | null;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  consecutiveFailures: number;
  lastErrorCode: 'PING_REQUEST_FAILED' | null;
}

export class ExchangeExecutionService {
  private deps: ExchangeExecutionServiceDependencies;
  private currentExchangePingMs: number | null = null;
  private exchangePingHistory: { timestamp: number; pingMs: number }[] = [];
  private pingInterval: NodeJS.Timeout | null = null;
  private lastPingAttemptAt: number | null = null;
  private lastPingSuccessAt: number | null = null;
  private lastPingFailureAt: number | null = null;
  private consecutivePingFailures = 0;
  private lastPingErrorCode: 'PING_REQUEST_FAILED' | null = null;
  private lastPingOutcome: 'SUCCESS' | 'FAILURE' | null = null;

  constructor(deps: ExchangeExecutionServiceDependencies) {
    this.deps = deps;
  }

  public getRealTradeEngineDeps(): RealTradeEngineDependencies {
    return {
      isRealTradingAllowed: this.deps.isRealTradingAllowed,
      getGlobalSettings: this.deps.getGlobalSettings,
      saveSettings: this.deps.saveSettings,
      autopilotFailedSymbols: this.deps.autopilotFailedSymbols,
      isWeexApiSupported: this.deps.isWeexApiSupported,
      formatFuturesSymbol: this.deps.formatFuturesSymbol,
      enrichExchangeError: this.deps.enrichExchangeError,
      onTradePermissionDenied: this.deps.onTradePermissionDenied
    };
  }

  public getCurrentExchangePingMs(): number | null {
    return this.currentExchangePingMs;
  }

  public getExchangePingHistory(): { timestamp: number; pingMs: number }[] {
    return [...this.exchangePingHistory];
  }

  public getExchangePingHealth(): ExchangePingHealth {
    const config = this.deps.getGlobalSettings()?.exchangeApiConfig;
    const configured = Boolean(config?.isEnabled && config?.apiKey);
    const latestAttemptFailed = this.lastPingOutcome === 'FAILURE';
    const status: ExchangePingConnectionStatus = !configured
      ? 'NOT_CONFIGURED'
      : latestAttemptFailed
        ? 'FAILED'
        : this.lastPingSuccessAt !== null
          ? 'HEALTHY'
          : 'NEVER_MEASURED';

    return {
      status,
      configured,
      currentPingMs: this.currentExchangePingMs,
      lastAttemptAt: this.lastPingAttemptAt,
      lastSuccessAt: this.lastPingSuccessAt,
      lastFailureAt: this.lastPingFailureAt,
      consecutiveFailures: this.consecutivePingFailures,
      lastErrorCode: status === 'FAILED' ? this.lastPingErrorCode : null
    };
  }

  public getCcxtClient(config: { exchange: string; apiKey: string; apiSecret?: string; password?: string; passphrase?: string }) {
    return engineGetCcxtClient(config, this.deps.isRealTradingAllowed());
  }

  /**
   * Account reads must remain available while real orders are disabled.
   * Order execution continues to use the gated getCcxtClient() path above.
   */
  public getReadOnlyCcxtClient(config: { exchange: string; apiKey: string; apiSecret?: string; password?: string; passphrase?: string }) {
    return engineGetCcxtClient(config, true);
  }

  public getCcxtClientConstructionCount(): number {
    return engineGetCcxtClientConstructionCount();
  }

  public getAllConfiguredExchangeAccounts() {
    return engineGetAllConfiguredExchangeAccounts(this.deps.getGlobalSettings());
  }

  public async executeWithRetry(fn: () => Promise<any>, desc: string, retries = 3, initialDelay = 1000): Promise<any> {
    return engineExecuteWithRetry(fn, desc, this.getRealTradeEngineDeps(), retries, initialDelay);
  }

  public async executeRealOpenOnExchange(
    symbol: string,
    side: string,
    amount: number,
    leverage: number,
    stopLoss?: number | { targetPrice: number; timeoutMs?: number; pollIntervalMs?: number },
    takeProfit?: number,
    options?: { maxNotionalUsd?: number }
  ): Promise<RealTradeExecutionResult> {
    return engineExecuteRealOpenOnExchange(symbol, side, amount, leverage, stopLoss, takeProfit, this.getRealTradeEngineDeps(), undefined, options);
  }

  public async setRealTradeSlTpOnExchange(
    symbol: string,
    side: string,
    stopLoss?: number | null,
    takeProfit?: number | null
  ): Promise<boolean> {
    return engineSetRealTradeSlTpOnExchange(symbol, side, stopLoss, takeProfit, this.getRealTradeEngineDeps());
  }

  public async cancelAllOrdersAndTriggers(client: any, formattedSymbol: string, force = false): Promise<void> {
    return engineCancelAllOrdersAndTriggers(client, formattedSymbol, this.getRealTradeEngineDeps(), force);
  }

  public async executeRealPartialCloseOnExchange(symbol: string, side: string, ratio: number, options?: RealCloseOptions): Promise<RealTradeExecutionResult> {
    return engineExecuteRealPartialCloseOnExchange(symbol, side, ratio, this.getRealTradeEngineDeps(), options);
  }

  public async executeRealCloseOnExchange(symbol: string, side: string, options?: RealCloseOptions): Promise<RealTradeExecutionResult> {
    return engineExecuteRealCloseOnExchange(symbol, side, this.getRealTradeEngineDeps(), options);
  }

  public async pingExchangeServer(): Promise<void> {
    const config = this.deps.getGlobalSettings()?.exchangeApiConfig;
    if (!config?.isEnabled || !config?.apiKey) {
      this.currentExchangePingMs = null;
      return;
    }

    this.lastPingAttemptAt = Date.now();
    try {
      const client = this.getReadOnlyCcxtClient(config);
      if (!client) {
        this.currentExchangePingMs = null;
        return;
      }

      const start = Date.now();
      if (client.has['fetchTime']) {
        await client.fetchTime();
      } else if (client.has['fetchStatus']) {
        await client.fetchStatus();
      } else {
        await client.fetchBalance();
      }
      const diff = Date.now() - start;
      this.currentExchangePingMs = diff;
      this.lastPingSuccessAt = Date.now();
      this.lastPingOutcome = 'SUCCESS';
      this.consecutivePingFailures = 0;
      this.lastPingErrorCode = null;
      this.exchangePingHistory.push({ timestamp: this.lastPingSuccessAt, pingMs: diff });
      if (this.exchangePingHistory.length > 200) this.exchangePingHistory.shift();

      if (diff > 300) {
        logStructured('warn', 'LATENCY', `High execution latency detected: ${diff}ms. Autopilot orders may experience slippage!`, undefined, { pingMs: diff });
      } else {
        logStructured('info', 'LATENCY', `Raw connection response delay: ${diff}ms`, undefined, { pingMs: diff });
      }
    } catch (err: any) {
      this.currentExchangePingMs = null;
      this.lastPingFailureAt = Date.now();
      this.lastPingOutcome = 'FAILURE';
      this.consecutivePingFailures++;
      this.lastPingErrorCode = 'PING_REQUEST_FAILED';
      logStructured('warn', 'LATENCY', `Unable to estimate API ping response: ${err.message || err}`);
    }
  }

  public startPingMonitor(intervalMs = 15000): void {
    if (this.pingInterval || process.env.OFFLINE_MODE === '1' || process.env.TEST_MODE === '1') return;
    this.pingInterval = setInterval(() => {
      void this.pingExchangeServer();
    }, intervalMs);
    this.pingInterval.unref?.();
  }

  public stopPingMonitor(): void {
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
  }
}
