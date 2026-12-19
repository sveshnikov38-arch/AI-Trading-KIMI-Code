import { compileTelegramStats as serviceCompileTelegramStats, getVirtualBalanceText as serviceGetVirtualBalanceText, toggleRealAutopilotText, pollTelegramUpdates as servicePollTelegramUpdates } from './telegramService.ts';

export interface TelegramBotServiceContext {
  getGlobalSettings: () => any;
  saveSettings: () => Promise<void> | void;
  getVirtualTrades: () => any[];
  getVirtualBalance: () => number;
  getStartOfDayBalance: () => number;
  getAiKnowledgeBaseCount: () => number;
  getReadOnlyCcxtClient: (config: any) => any;
  fetchCachedRealBalance: (client: any, defaultType: string, force: boolean, context: string) => Promise<any>;
  WEEX_HEADERS?: Record<string, string>;
  isMainThread: boolean;
}

export function createTelegramBotService(ctx: TelegramBotServiceContext) {
  let pollingInFlight = false;
  let pollingTimer: NodeJS.Timeout | null = null;

  const finiteBalance = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

  async function compileTelegramStats(): Promise<string> {
    let realBalanceUsdt: number | null = null;
    let realBalanceError: string | null = null;
    const globalSettings = ctx.getGlobalSettings();
    const config = globalSettings.exchangeApiConfig;

    if (config && config.isEnabled && config.apiKey) {
      try {
        const client = ctx.getReadOnlyCcxtClient(config);
        if (!client) {
          realBalanceError = 'Read-only клиент недоступен';
        } else {
          const balance = await ctx.fetchCachedRealBalance(client, 'swap', false, 'fetchBalance for stats text');
          const total = balance?.USDT?.total;
          const free = balance?.USDT?.free;
          if (finiteBalance(total)) realBalanceUsdt = total;
          else if (finiteBalance(free)) realBalanceUsdt = free;
          else realBalanceError = 'Биржа вернула некорректный баланс USDT';
        }
      } catch {
        realBalanceError = 'Запрос read-only баланса не выполнен';
      }
    }

    return serviceCompileTelegramStats({
      virtualTrades: ctx.getVirtualTrades(),
      virtualBalance: ctx.getVirtualBalance(),
      startOfDayBalance: ctx.getStartOfDayBalance(),
      aiKnowledgeBaseCount: ctx.getAiKnowledgeBaseCount(),
      autopilotAggressiveness: globalSettings.autopilotAggressiveness,
      exchangeConfig: config,
      realBalanceUsdt,
      realBalanceError
    });
  }

  function getVirtualBalanceText(): string {
    return serviceGetVirtualBalanceText({
      virtualTrades: ctx.getVirtualTrades(),
      virtualBalance: ctx.getVirtualBalance(),
      startOfDayBalance: ctx.getStartOfDayBalance()
    });
  }

  async function getRealBalanceText(): Promise<string> {
    const globalSettings = ctx.getGlobalSettings();
    const config = globalSettings.exchangeApiConfig;
    if (!config?.apiKey || !config?.apiSecret || !config?.password) {
      return `❌ <b>РЕАЛЬНЫЙ БАЛАНС</b>\n\nДля read-only проверки WEEX необходимо сохранить API Key, API Secret и Passphrase через Настройки → Интеграции.`;
    }
    try {
      const client = ctx.getReadOnlyCcxtClient(config);
      if (!client) return `❌ <b>РЕАЛЬНЫЙ БАЛАНС</b>\n\nRead-only клиент WEEX недоступен.`;
      const balance = await ctx.fetchCachedRealBalance(client, 'swap', false, 'fetchBalance for Telegram balance command');
      const usdt = balance?.USDT;
      const total = finiteBalance(usdt?.total)
        ? usdt.total
        : finiteBalance(usdt?.free) && finiteBalance(usdt?.used)
          ? usdt.free + usdt.used
          : null;
      const free = finiteBalance(usdt?.free) ? usdt.free : null;
      const used = finiteBalance(usdt?.used)
        ? usdt.used
        : total !== null && free !== null
          ? total - free
          : null;
      if (total === null) {
        return `❌ <b>РЕАЛЬНЫЙ БАЛАНС</b>\n\nБиржа вернула неполный или некорректный баланс USDT. Нулевое значение не подставляется.`;
      }

      let text = `🟢 <b>БАЛАНС НА РЕАЛЬНОЙ БИРЖЕ (WEEX, READ-ONLY)</b>\n\n` +
                 `• Всего: <b>${total.toFixed(2)} USDT</b>\n`;
      if (free !== null) text += `• Свободно: <code>${free.toFixed(2)} USDT</code>\n`;
      if (used !== null) text += `• Используется: <code>${used.toFixed(2)} USDT</code>\n`;
      text += `\n<i>Интеграция: <b>${config.isEnabled ? 'ВКЛЮЧЕНА' : 'ВЫКЛЮЧЕНА'}</b>. Этот запрос не создаёт ордера и не подтверждает разрешение REAL.</i>`;
      return text;
    } catch {
      return `❌ <b>РЕАЛЬНЫЙ БАЛАНС</b>\n\nRead-only запрос к WEEX завершился ошибкой. Проверьте сеть, региональную доступность и права Futures Read. Секреты и технический ответ биржи в чат не выводятся.`;
    }
  }

  function toggleRealAutopilot(): string {
    const globalSettings = ctx.getGlobalSettings();
    return toggleRealAutopilotText(globalSettings.exchangeApiConfig);
  }

  async function pollTelegramUpdates(): Promise<void> {
    if (pollingInFlight || process.env.OFFLINE_MODE === '1' || process.env.TEST_MODE === '1') return;
    pollingInFlight = true;
    try {
      const globalSettings = ctx.getGlobalSettings();
      await servicePollTelegramUpdates({
        getBots: () => globalSettings.telegramBots || [],
        getGlobalSettings: () => globalSettings,
        saveSettings: ctx.saveSettings,
        compileStats: compileTelegramStats,
        getVirtualBalance: getVirtualBalanceText,
        getRealBalance: getRealBalanceText,
        toggleAutopilot: toggleRealAutopilot
      });
    } finally {
      pollingInFlight = false;
    }
  }

  function startPollingLoop(intervalMs: number = 5000): NodeJS.Timeout | null {
    if (!ctx.isMainThread || process.env.OFFLINE_MODE === '1' || process.env.TEST_MODE === '1') return null;
    if (pollingTimer) return pollingTimer;
    pollingTimer = setInterval(() => {
      void pollTelegramUpdates();
    }, intervalMs);
    pollingTimer.unref?.();
    return pollingTimer;
  }

  function stopPollingLoop(): void {
    if (pollingTimer) clearInterval(pollingTimer);
    pollingTimer = null;
  }

  return {
    compileTelegramStats,
    getVirtualBalanceText,
    getRealBalanceText,
    toggleRealAutopilot,
    pollTelegramUpdates,
    startPollingLoop,
    stopPollingLoop
  };
}
