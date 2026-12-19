import { afterEach, describe, it, expect, vi } from 'vitest';
import { createTelegramBotService, type TelegramBotServiceContext } from './telegramBotService.ts';
import {
  compileTelegramStats,
  createTelegramSignalNotifier,
  formatTelegramSignal,
  pollTelegramUpdates,
  sendTelegramMessage,
  sendTelegramTestMessage
} from './telegramService.ts';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function createContext(overrides: Partial<TelegramBotServiceContext> = {}): TelegramBotServiceContext {
  return {
    getGlobalSettings: () => ({ telegramBots: [], exchangeApiConfig: { isEnabled: false } }),
    saveSettings: vi.fn(),
    getVirtualTrades: () => [],
    getVirtualBalance: () => 1000,
    getStartOfDayBalance: () => 1000,
    getAiKnowledgeBaseCount: () => 10,
    getReadOnlyCcxtClient: vi.fn(() => ({})),
    fetchCachedRealBalance: vi.fn().mockResolvedValue({ USDT: { total: 500, free: 450, used: 50 } }),
    isMainThread: false,
    ...overrides
  };
}

describe('telegramBotService', () => {
  it('correctly generates virtual balance text', () => {
    const mockSettings = {
      telegramBots: [],
      exchangeApiConfig: { isEnabled: false }
    };
    const service = createTelegramBotService({
      getGlobalSettings: () => mockSettings,
      saveSettings: vi.fn(),
      getVirtualTrades: () => [
        { id: '1', status: 'OPEN', symbol: 'BTC/USDT', side: 'SHORT', entryPrice: 60000, currentPrice: 59000, leverage: 5, amount: 50 }
      ],
      getVirtualBalance: () => 1050,
      getStartOfDayBalance: () => 1000,
      getAiKnowledgeBaseCount: () => 12,
      getReadOnlyCcxtClient: vi.fn(),
      fetchCachedRealBalance: vi.fn().mockResolvedValue({ USDT: { total: 500, free: 450 } }),
      isMainThread: false
    });

    const text = service.getVirtualBalanceText();
    expect(text).toContain('ВИРТУАЛЬНЫЙ БАЛАНС');
    expect(text).toContain('$1050.00 USDT');
    expect(text).toContain('Открытых позиций: <b>1</b>');
  });

  it('keeps Telegram autopilot command read-only and never mutates REAL settings', () => {
    const mockSettings = {
      telegramBots: [],
      exchangeApiConfig: { isEnabled: false, exchange: 'weex' }
    };
    const saveFn = vi.fn();
    const service = createTelegramBotService(createContext({
      getGlobalSettings: () => mockSettings,
      saveSettings: saveFn
    }));

    const reply = service.toggleRealAutopilot();
    expect(mockSettings.exchangeApiConfig.isEnabled).toBe(false);
    expect(saveFn).not.toHaveBeenCalled();
    expect(reply).toContain('ТОЛЬКО СТАТУС');
    expect(reply).toContain('ВЫКЛЮЧЕНА');
    expect(reply).toContain('Настройки → Интеграции');
    expect(reply).toContain('REAL включается отдельно');
  });
});


function telegramResponse(body: any, status = 200): any {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: vi.fn().mockResolvedValue(body)
  };
}

describe('Telegram NET statistics and signal formatting', () => {
  it('uses only recorded finite NET, calculates win rate by NET, and reports exclusions', async () => {
    const text = await compileTelegramStats({
      virtualTrades: [
        { status: 'CLOSED', pnl: 5, pnlPercent: -100 },
        { status: 'CLOSED', pnl: -2, pnlPercent: 100 },
        { status: 'CLOSED', pnlPercent: 50 },
        { status: 'CLOSED', pnl: null }
      ],
      virtualBalance: 1003,
      startOfDayBalance: 1000,
      aiKnowledgeBaseCount: 10,
      exchangeConfig: { isEnabled: false, exchange: 'weex' }
    });

    expect(text).toContain('Закрытые сделки: <b>4</b>');
    expect(text).toContain('С записанным NET: <b>2</b>');
    expect(text).toContain('Исключено без корректного NET: <b>2</b>');
    expect(text).toContain('Win Rate по NET: <b>50.0%</b>');
    expect(text).toContain('Суммарный NET после издержек: <b>+$3.00 USDT</b>');
  });

  it('does not invent probability, leverage, KDJ, risk or hardcoded exits in signal messages', () => {
    const text = formatTelegramSignal({
      cleanSymbol: 'BTC/USDT:USDT',
      price: 60000,
      side: 'SHORT',
      high: 61000,
      funding: 0.0001,
      trueRsi: 72,
      bbStatus: 'OVERBOUGHT',
      dropProb: Number.NaN,
      idealEntryMin: Number.NaN,
      idealEntryMax: Number.NaN,
      recentHigh: 61500,
      recentLow: 59000,
      exName: 'WEEX',
      exLink: 'https://www.weex.com/',
      aiRationale: '<b>model comment</b>'
    });

    expect(text).toContain('Информационный торговый сигнал');
    expect(text).toContain('не подтверждение ордера');
    expect(text).toContain('&lt;b&gt;model comment&lt;/b&gt;');
    expect(text).not.toContain('~75%');
    expect(text).not.toContain('KDJ');
    expect(text).not.toContain('Изолированная');
    expect(text).not.toContain('TP1');
    expect(text).not.toContain('Стоп-лосс');
    expect(text).not.toContain('на 2% от депозита');
  });
});

describe('Telegram WEEX read-only balance integration', () => {
  it('uses the read-only client and preserves a legitimate zero total instead of substituting free balance', async () => {
    const readOnlyClient = { id: 'readonly' };
    const getReadOnlyCcxtClient = vi.fn(() => readOnlyClient);
    const service = createTelegramBotService(createContext({
      getGlobalSettings: () => ({
        exchangeApiConfig: { isEnabled: true, apiKey: 'key', apiSecret: 'secret', password: 'pass' }
      }),
      getReadOnlyCcxtClient,
      fetchCachedRealBalance: vi.fn().mockResolvedValue({ USDT: { total: 0, free: 99 } })
    }));

    const text = await service.compileTelegramStats();
    expect(getReadOnlyCcxtClient).toHaveBeenCalledTimes(1);
    expect(text).toContain('<b>0.00 USDT</b>');
    expect(text).not.toContain('<b>99.00 USDT</b>');
  });

  it('reports an unavailable balance without fabricating zeroes or exposing exchange errors', async () => {
    const service = createTelegramBotService(createContext({
      getGlobalSettings: () => ({
        exchangeApiConfig: { isEnabled: true, apiKey: 'key', apiSecret: 'secret', password: 'pass' }
      }),
      fetchCachedRealBalance: vi.fn().mockRejectedValue(new Error('private technical details <failed>'))
    }));

    const text = await service.getRealBalanceText();
    expect(text).toContain('Read-only запрос к WEEX завершился ошибкой');
    expect(text).not.toContain('private technical details');
    expect(text).not.toContain('0.00 USDT');
  });
});

describe('Telegram API response validation and polling lifecycle', () => {
  it('rejects Telegram API-level errors even when HTTP status is 200 and redacts the token', async () => {
    const token = 'secret-token-value';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(telegramResponse({ ok: false, description: `Unauthorized ${token}` })));

    const result = await sendTelegramTestMessage(token, '123');
    expect(result.success).toBe(false);
    expect(result.error).toContain('Unauthorized');
    expect(result.error).not.toContain(token);
  });

  it('rejects non-OK HTTP and malformed JSON responses', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(telegramResponse({ ok: false, description: 'Bad Request' }, 400))
      .mockResolvedValueOnce({ ok: true, status: 200, json: vi.fn().mockRejectedValue(new Error('invalid json')) });
    vi.stubGlobal('fetch', fetchMock);

    const rejected = await sendTelegramTestMessage('token', '123');
    const malformed = await sendTelegramTestMessage('token', '123');
    expect(rejected).toEqual({ success: false, error: 'Bad Request' });
    expect(malformed.success).toBe(false);
    expect(malformed.error).toContain('invalid JSON');
  });

  it('logs rejected notification delivery instead of treating an HTTP/API failure as success', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(telegramResponse({ ok: false, description: 'Forbidden' })));

    const delivery = await sendTelegramMessage('test', undefined, {
      getBots: () => [{ id: '1', botToken: 'token', chatId: '123', isEnabled: true }]
    });
    await vi.runAllTimersAsync();

    expect(delivery).toMatchObject({ attempted: 1, sent: 0, failed: 1, skipped: 0 });
    expect(delivery.errors.join(' ')).toContain('Forbidden');
    expect(warn).toHaveBeenCalled();
    expect(warn.mock.calls.flat().join(' ')).toContain('Forbidden');
  });

  it('rolls back aggressiveness and reports failure when durable settings persistence fails', async () => {
    const settings = { autopilotAggressiveness: 'conservative' };
    const sentBodies: any[] = [];
    const fetchMock = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.body) sentBodies.push(JSON.parse(String(init.body)));
      if (!init?.body) {
        return telegramResponse({
          ok: true,
          result: [{ update_id: 910001, message: { text: '/set_agg_moderate', chat: { id: 123 } } }]
        });
      }
      return telegramResponse({ ok: true, result: {} });
    });
    vi.stubGlobal('fetch', fetchMock);
    const saveSettings = vi.fn().mockRejectedValue(new Error('disk full'));

    await pollTelegramUpdates({
      getBots: () => [{ id: 'persist-failure', botToken: 'token', chatId: '123', isEnabled: true }],
      getGlobalSettings: () => settings,
      saveSettings,
      compileStats: async () => '',
      getVirtualBalance: () => '',
      getRealBalance: async () => '',
      toggleAutopilot: () => ''
    });

    expect(saveSettings).toHaveBeenCalledTimes(1);
    expect(settings.autopilotAggressiveness).toBe('conservative');
    expect(sentBodies).toHaveLength(1);
    expect(sentBodies[0].text).toContain('Настройка не сохранена');
    expect(sentBodies[0].text).not.toContain('Уровень агрессивности сохранён');
  });

  it('does not start polling in offline/test mode and suppresses overlapping poll runs', async () => {
    vi.stubEnv('TEST_MODE', '1');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const settings = {
      telegramBots: [{ id: 'offline', botToken: 'token', chatId: '123', isEnabled: true }],
      exchangeApiConfig: { isEnabled: false }
    };
    const service = createTelegramBotService(createContext({
      getGlobalSettings: () => settings,
      isMainThread: true
    }));

    expect(service.startPollingLoop(1000)).toBeNull();
    await service.pollTelegramUpdates();
    expect(fetchMock).not.toHaveBeenCalled();

    vi.stubEnv('TEST_MODE', '0');
    let resolveFetch: ((value: any) => void) | undefined;
    fetchMock.mockImplementation(() => new Promise(resolve => { resolveFetch = resolve; }));
    const first = service.pollTelegramUpdates();
    await Promise.resolve();
    await service.pollTelegramUpdates();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    resolveFetch?.(telegramResponse({ ok: true, result: [] }));
    await first;
  });
});


describe('Telegram signal notifications', () => {
  const signals = [
    { symbol: 'BTC/USDT:USDT', signal: 'LONG', price: 60000, aiScore: 91, smartLimitTarget: 59800, matchedPattern: 'Support Bounce' },
    { symbol: 'ETH/USDT:USDT', signal: 'SHORT', price: 3000, aiScore: 86, smartLimitTarget: 3030, matchedPattern: 'False Breakout' },
    { symbol: 'SOL/USDT:USDT', signal: 'LONG', price: 100, aiScore: 82, smartLimitTarget: 99, matchedPattern: 'Bottom Reversal' },
    { symbol: 'XRP/USDT:USDT', signal: 'SHORT', price: 1, aiScore: 79, matchedPattern: 'Low Score' }
  ];

  it('primes the first scan, then sends at most three deduplicated signals after cooldown', async () => {
    const send = vi.fn().mockResolvedValue({ sent: 1, failed: 0 });
    const notify = createTelegramSignalNotifier(send, symbol => `https://www.weex.com/trade/${symbol}`);
    const settings = { telegramSignalNotificationsEnabled: true, telegramSignalMinScore: 80 };
    const start = Date.UTC(2026, 11, 18, 12, 0, 0);

    expect(await notify(signals, settings, start)).toEqual({ primed: true, sent: 0 });
    expect(send).not.toHaveBeenCalled();

    expect(await notify(signals, settings, start + 5 * 60 * 1000)).toEqual({ primed: false, sent: 0 });
    expect(await notify(signals, settings, start + 15 * 60 * 1000)).toEqual({ primed: false, sent: 3 });
    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.calls.map(call => call[0].cleanSymbol)).toEqual([
      'BTC/USDT:USDT',
      'ETH/USDT:USDT',
      'SOL/USDT:USDT'
    ]);
    expect(send.mock.calls[0][0].aiRationale).toBe('Support Bounce');

    expect(await notify(signals, settings, start + 16 * 60 * 1000)).toEqual({ primed: false, sent: 0 });
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('stays disabled and retries delivery failures without advancing the cooldown', async () => {
    const send = vi.fn()
      .mockResolvedValueOnce({ sent: 0, failed: 1 })
      .mockResolvedValue({ sent: 1, failed: 0 });
    const notify = createTelegramSignalNotifier(send, () => 'https://www.weex.com/');
    const start = Date.UTC(2026, 11, 18, 12, 0, 0);

    expect(await notify(signals, { telegramSignalNotificationsEnabled: false }, start)).toEqual({ primed: false, sent: 0 });
    expect(send).not.toHaveBeenCalled();

    const enabled = { telegramSignalNotificationsEnabled: true, telegramSignalMinScore: 80 };
    await notify(signals, enabled, start);
    expect(await notify(signals, enabled, start + 15 * 60 * 1000)).toEqual({ primed: false, sent: 2 });
    expect(await notify(signals, enabled, start + 15 * 60 * 1000 + 1000)).toEqual({ primed: false, sent: 1 });
    expect(send).toHaveBeenCalledTimes(4);
  });
});
