import { describe, it, expect, vi } from 'vitest';
import { createSettingsRouter, type SettingsRouterContext } from './settingsRoutes.ts';
import { createSystemRouter, type SystemRouterContext } from './systemRoutes.ts';
import { CONFIGURED_SECRET_MASK } from '../utils/settingsSanitizer.ts';
import { EXIT_LOGIC_VERSION } from '../services/exitPolicy.ts';

describe('Settings Router Security Tests', () => {
  const createMockRes = () => {
    const res: any = {
      statusCode: 200,
      jsonData: null,
      headers: {},
      status: vi.fn().mockImplementation((code: number) => {
        res.statusCode = code;
        return res;
      }),
      json: vi.fn().mockImplementation((data: any) => {
        res.jsonData = data;
        return res;
      }),
      setHeader: vi.fn().mockImplementation((k: string, v: string) => {
        res.headers[k] = v;
        return res;
      })
    };
    return res;
  };

  const getHandler = (router: any, path: string, method: string) => {
    const layer = router.stack.find((l: any) => l.route && l.route.path === path && l.route.methods[method.toLowerCase()]);
    if (!layer) throw new Error(`Route ${method} ${path} not found`);
    return layer.route.stack[0].handle;
  };

  it('GET /settings masks exchange secrets and telegram credentials', async () => {
    const realSettings = {
      exchangeApiConfig: {
        exchange: 'weex',
        apiKey: 'unit-key',
        apiSecret: 'super-secret-secret',
        password: 'super-secret-passphrase',
        isEnabled: true
      },
      telegramBots: [
        { id: '1', name: 'Bot', botToken: '1234:TOKEN', chatId: '999999', isEnabled: true }
      ]
    };

    const mockCtx: Partial<SettingsRouterContext> = {
      getGlobalSettings: vi.fn().mockReturnValue(realSettings),
      getLastSanitizationStatus: vi.fn().mockReturnValue({ sanitized: false }),
      saveSettings: vi.fn()
    };

    const router = createSettingsRouter(mockCtx as SettingsRouterContext);
    const handler = getHandler(router, '/settings', 'get');
    const res = createMockRes();

    await handler({} as any, res);

    expect(res.jsonData.success).toBe(true);
    expect(res.jsonData.data.exchangeApiConfig.apiKey).toBe(CONFIGURED_SECRET_MASK);
    expect(res.jsonData.data.exchangeApiConfig.apiSecret).toBe(CONFIGURED_SECRET_MASK);
    expect(res.jsonData.data.exchangeApiConfig.password).toBe(CONFIGURED_SECRET_MASK);
    expect(res.jsonData.data.telegramBots[0].botToken).toBe(CONFIGURED_SECRET_MASK);
    expect(res.jsonData.data.telegramBots[0].chatId).toBe(CONFIGURED_SECRET_MASK);

    // In-memory settings must retain actual secret values
    expect(realSettings.exchangeApiConfig.apiKey).toBe('unit-key');
    expect(realSettings.exchangeApiConfig.apiSecret).toBe('super-secret-secret');
    expect(realSettings.telegramBots[0].botToken).toBe('1234:TOKEN');
  });

  it('POST /settings preserves existing secrets when ***configured*** is submitted', async () => {
    const realSettings = {
      exchangeApiConfig: {
        exchange: 'weex',
        apiKey: 'original-api-key',
        apiSecret: 'original-api-secret',
        password: 'original-password',
        isEnabled: true
      },
      telegramBots: [
        { id: '1', name: 'Bot 1', botToken: 'original-bot-token', chatId: 'original-chat-id', isEnabled: true }
      ]
    };

    const mockCtx: Partial<SettingsRouterContext> = {
      getGlobalSettings: vi.fn().mockReturnValue(realSettings),
      getAutopilotFailedSymbols: vi.fn().mockReturnValue(new Set()),
      getLastSanitizationStatus: vi.fn().mockReturnValue({ sanitized: false }),
      saveSettings: vi.fn()
    };

    const router = createSettingsRouter(mockCtx as SettingsRouterContext);
    const handler = getHandler(router, '/settings', 'post');
    const res = createMockRes();

    // Client posts back masked secrets along with an updated setting
    const req: any = {
      body: {
        exchangeApiConfig: {
          exchange: 'weex',
          apiKey: CONFIGURED_SECRET_MASK,
          apiSecret: CONFIGURED_SECRET_MASK,
          password: CONFIGURED_SECRET_MASK,
          isEnabled: false
        },
        telegramBots: [
          { id: '1', name: 'Bot 1 Updated', botToken: CONFIGURED_SECRET_MASK, chatId: CONFIGURED_SECRET_MASK, isEnabled: false }
        ]
      }
    };

    await handler(req, res);

    expect(mockCtx.saveSettings).toHaveBeenCalled();
    // Real secrets are preserved
    expect(realSettings.exchangeApiConfig.apiKey).toBe('original-api-key');
    expect(realSettings.exchangeApiConfig.apiSecret).toBe('original-api-secret');
    expect(realSettings.exchangeApiConfig.password).toBe('original-password');
    expect(realSettings.exchangeApiConfig.isEnabled).toBe(false);
    expect(realSettings.telegramBots[0].botToken).toBe('original-bot-token');
    expect(realSettings.telegramBots[0].chatId).toBe('original-chat-id');
    expect(realSettings.telegramBots[0].name).toBe('Bot 1 Updated');

    // And returned response is sanitized
    expect(res.jsonData.data.exchangeApiConfig.apiKey).toBe(CONFIGURED_SECRET_MASK);
  });

  it('POST /settings updates secrets when a new non-masked value is provided', async () => {
    const realSettings = {
      exchangeApiConfig: {
        exchange: 'mexc',
        apiKey: 'old-api-key',
        apiSecret: 'old-secret',
        password: 'old-password',
        isEnabled: false
      },
      telegramBots: []
    };

    const mockCtx: Partial<SettingsRouterContext> = {
      getGlobalSettings: vi.fn().mockReturnValue(realSettings),
      getAutopilotFailedSymbols: vi.fn().mockReturnValue(new Set()),
      getLastSanitizationStatus: vi.fn().mockReturnValue({ sanitized: false }),
      saveSettings: vi.fn()
    };

    const router = createSettingsRouter(mockCtx as SettingsRouterContext);
    const handler = getHandler(router, '/settings', 'post');
    const res = createMockRes();

    const req: any = {
      body: {
        exchangeApiConfig: {
          exchange: 'weex',
          apiKey: 'new-brand-key',
          apiSecret: 'new-brand-secret',
          password: 'new-brand-pass',
          isEnabled: true
        }
      }
    };

    await handler(req, res);

    expect(realSettings.exchangeApiConfig.apiKey).toBe('new-brand-key');
    expect(realSettings.exchangeApiConfig.apiSecret).toBe('new-brand-secret');
    expect(realSettings.exchangeApiConfig.password).toBe('new-brand-pass');
    expect(realSettings.exchangeApiConfig.exchange).toBe('weex');
  });

  it('POST /settings/exchange/test rejects incomplete WEEX credentials before exchange access', async () => {
    const mockCtx: Partial<SettingsRouterContext> = {
      getGlobalSettings: vi.fn().mockReturnValue({ exchangeApiConfig: {} })
    };
    const router = createSettingsRouter(mockCtx as SettingsRouterContext);
    const handler = getHandler(router, '/settings/exchange/test', 'post');

    for (const body of [
      { exchange: 'weex', apiKey: '', apiSecret: 'secret', password: 'pass' },
      { exchange: 'weex', apiKey: 'key', apiSecret: '', password: 'pass' },
      { exchange: 'weex', apiKey: 'key', apiSecret: 'secret', password: '' }
    ]) {
      const res = createMockRes();
      await handler({ body } as any, res);
      expect(res.statusCode).toBe(400);
      expect(res.jsonData).toEqual({
        success: false,
        error: 'Для WEEX необходимо указать API Key, API Secret и Passphrase'
      });
    }
  });

  it('POST /settings persists isOteEntryEnabled flag correctly', async () => {
    const realSettings: any = {
      isOteEntryEnabled: false
    };

    const mockCtx: Partial<SettingsRouterContext> = {
      getGlobalSettings: vi.fn().mockReturnValue(realSettings),
      getAutopilotFailedSymbols: vi.fn().mockReturnValue(new Set()),
      getLastSanitizationStatus: vi.fn().mockReturnValue({ sanitized: false }),
      saveSettings: vi.fn()
    };

    const router = createSettingsRouter(mockCtx as SettingsRouterContext);
    const handler = getHandler(router, '/settings', 'post');
    const res = createMockRes();

    const req: any = {
      body: {
        isOteEntryEnabled: true
      }
    };

    await handler(req, res);

    expect(mockCtx.saveSettings).toHaveBeenCalled();
    expect(realSettings.isOteEntryEnabled).toBe(true);
    expect(res.jsonData.data.isOteEntryEnabled).toBe(true);
  });

  it('POST /settings persists Phase 2-3 model and guard feature flags', async () => {
    const realSettings: any = {};

    const mockCtx: Partial<SettingsRouterContext> = {
      getGlobalSettings: vi.fn().mockReturnValue(realSettings),
      getAutopilotFailedSymbols: vi.fn().mockReturnValue(new Set()),
      getLastSanitizationStatus: vi.fn().mockReturnValue({ sanitized: false }),
      saveSettings: vi.fn()
    };

    const router = createSettingsRouter(mockCtx as SettingsRouterContext);
    const handler = getHandler(router, '/settings', 'post');
    const res = createMockRes();

    await handler({
      body: {
        regimeUsesRealBtcCandles: true,
        blockEntriesOnEstimatedFeatures: true,
        modelSideAwareFeatures: true,
        requireModelMaturity: true,
        modelMinSamplesForAdjustment: 100
      }
    } as any, res);

    expect(mockCtx.saveSettings).toHaveBeenCalled();
    expect(realSettings.regimeUsesRealBtcCandles).toBe(true);
    expect(realSettings.blockEntriesOnEstimatedFeatures).toBe(true);
    expect(realSettings.modelSideAwareFeatures).toBe(true);
    expect(realSettings.requireModelMaturity).toBe(true);
    expect(realSettings.modelMinSamplesForAdjustment).toBe(100);
  });

  it('POST /settings normalizes legacy exchange values to weex and sanitizes session settings', async () => {
    const realSettings: any = {
      exchangeApiConfig: {
        exchange: 'weex',
        apiKey: 'key',
        apiSecret: 'secret',
        password: 'pass',
        isEnabled: true
      }
    };

    const mockCtx: Partial<SettingsRouterContext> = {
      getGlobalSettings: vi.fn().mockReturnValue(realSettings),
      getAutopilotFailedSymbols: vi.fn().mockReturnValue(new Set()),
      getLastSanitizationStatus: vi.fn().mockReturnValue({ sanitized: false }),
      saveSettings: vi.fn()
    };

    const router = createSettingsRouter(mockCtx as SettingsRouterContext);
    const handler = getHandler(router, '/settings', 'post');
    const res = createMockRes();

    const req: any = {
      body: {
        exchangeApiConfig: {
          exchange: 'mexc',
          apiKey: 'key-2',
          apiSecret: 'secret-2'
        },
        allowedSessions: ['INVALID', 'ASIAN', 'LONDON'],
        blockedHoursUtc: [5, 5, 23, 0, -1, 100]
      }
    };

    await handler(req, res);

    expect(realSettings.exchangeApiConfig.exchange).toBe('weex');
    expect(realSettings.allowedSessions).toEqual(['ASIAN', 'LONDON']);
    expect(realSettings.blockedHoursUtc).toEqual([0, 5, 23]);
  });

  it('GET /database/export masks settings in backup export', async () => {
    const cachedDB = {
      virtualTrades: [{ id: 'trade-1', symbol: 'BTCUSDT' }],
      settings: {
        exchangeApiConfig: {
          apiKey: 'secret-export-key',
          apiSecret: 'secret-export-secret',
          password: 'secret-export-password'
        },
        telegramBots: [{ botToken: 'secret-bot-token', chatId: '12345' }]
      }
    };

    const mockCtx: Partial<SystemRouterContext> = {
      getCachedDB: vi.fn().mockReturnValue(cachedDB)
    };

    const router = createSystemRouter(mockCtx as SystemRouterContext);
    const handler = getHandler(router, '/database/export', 'get');
    const res = createMockRes();

    await handler({} as any, res);

    expect(res.jsonData.virtualTrades).toEqual([{ id: 'trade-1', symbol: 'BTCUSDT' }]);
    expect(res.jsonData.settings.exchangeApiConfig.apiKey).toBe(CONFIGURED_SECRET_MASK);
    expect(res.jsonData.settings.exchangeApiConfig.apiSecret).toBe(CONFIGURED_SECRET_MASK);
    expect(res.jsonData.settings.telegramBots[0].botToken).toBe(CONFIGURED_SECRET_MASK);

    // In-memory cachedDB must NOT be modified
    expect(cachedDB.settings.exchangeApiConfig.apiKey).toBe('secret-export-key');
  });

  it('POST /settings persists evidenceUsesArchive & sanitized disabledPatterns and GET /effective-config exposes them', async () => {
    const realSettings: any = {
      evidenceUsesArchive: false,
      disabledPatterns: []
    };

    const settingsCtx: Partial<SettingsRouterContext> = {
      getGlobalSettings: vi.fn().mockReturnValue(realSettings),
      getAutopilotFailedSymbols: vi.fn().mockReturnValue(new Set()),
      getLastSanitizationStatus: vi.fn().mockReturnValue({ sanitized: false }),
      saveSettings: vi.fn()
    };

    const settingsRouter = createSettingsRouter(settingsCtx as SettingsRouterContext);
    const postSettingsHandler = getHandler(settingsRouter, '/settings', 'post');
    const res1 = createMockRes();

    await postSettingsHandler({
      body: {
        evidenceUsesArchive: true,
        disabledPatterns: ['  Pattern One ', '', 'pattern one', 123, 'Pattern Two']
      }
    } as any, res1);

    expect(realSettings.evidenceUsesArchive).toBe(true);
    expect(realSettings.disabledPatterns).toEqual(['Pattern One', 'Pattern Two']);
    expect(res1.jsonData.data.evidenceUsesArchive).toBe(true);
    expect(res1.jsonData.data.disabledPatterns).toEqual(['Pattern One', 'Pattern Two']);

    const systemRouter = createSystemRouter({
      getGlobalSettings: () => realSettings,
      getVirtualTrades: () => [],
      getKnowledgeBase: () => [],
      getCachedDB: () => ({}),
      requestDBSave: vi.fn(),
      streamEmitter: { emit: vi.fn(() => true) },
      queryStructuredLogs: () => ({ logs: [], total: 0 }),
      getCurrentExchangePingMs: () => 10,
      getExchangePingHistory: () => [],
      getProlivPeaks: () => [],
      getAiCommitteeCache: () => ({}),
      getSignalsCache: () => ({}),
      getPendingFrontendAiTasks: () => [],
      setPendingFrontendAiTasks: vi.fn()
    });
    const effectiveConfigHandler = getHandler(systemRouter, '/system/effective-config', 'get');
    const res2 = createMockRes();

    await effectiveConfigHandler({} as any, res2);
    expect(res2.jsonData.success).toBe(true);
    expect(res2.jsonData.flags.evidenceUsesArchive).toBe(true);
    expect(res2.jsonData.flags.disabledPatterns).toEqual(['Pattern One', 'Pattern Two']);

    for (const legacyValue of [null, '', 1]) {
      await postSettingsHandler({ body: { evidenceRequiredExitLogicVersion: legacyValue } } as any, createMockRes());
      expect(realSettings.evidenceRequiredExitLogicVersion).toBe(EXIT_LOGIC_VERSION);
    }
    await postSettingsHandler({ body: { evidenceRequiredExitLogicVersion: EXIT_LOGIC_VERSION + 1 } } as any, createMockRes());
    expect(realSettings.evidenceRequiredExitLogicVersion).toBe(EXIT_LOGIC_VERSION + 1);

    const res3 = createMockRes();
    await effectiveConfigHandler({} as any, res3);
    expect(res3.jsonData.flags.evidenceRequiredExitLogicVersion).toBe(EXIT_LOGIC_VERSION + 1);
    expect(res3.jsonData.versions.exitLogicVersion).toBe(EXIT_LOGIC_VERSION);
  });

  it('keeps REAL mode out of the generic settings mutation path', async () => {
    const realSettings: any = { tradingMode: 'virtual' };
    const mockCtx: Partial<SettingsRouterContext> = {
      getGlobalSettings: vi.fn().mockReturnValue(realSettings),
      getAutopilotFailedSymbols: vi.fn().mockReturnValue(new Set()),
      getLastSanitizationStatus: vi.fn().mockReturnValue({ sanitized: false }),
      saveSettings: vi.fn()
    };
    const router = createSettingsRouter(mockCtx as SettingsRouterContext);
    const handler = getHandler(router, '/settings', 'post');
    const res = createMockRes();

    await handler({ body: { tradingMode: 'real', aiMinConfidenceThreshold: 0.8 } } as any, res);

    expect(realSettings.tradingMode).toBe('virtual');
    expect(realSettings.aiMinConfidenceThreshold).toBe(0.8);
  });

  it('persists opt-in Telegram signal notification settings', async () => {
    const realSettings: any = { telegramSignalNotificationsEnabled: false, telegramSignalMinScore: 80 };
    const mockCtx: Partial<SettingsRouterContext> = {
      getGlobalSettings: vi.fn().mockReturnValue(realSettings),
      getAutopilotFailedSymbols: vi.fn().mockReturnValue(new Set()),
      getLastSanitizationStatus: vi.fn().mockReturnValue({ sanitized: false }),
      saveSettings: vi.fn()
    };
    const handler = getHandler(createSettingsRouter(mockCtx as SettingsRouterContext), '/settings', 'post');
    const res = createMockRes();

    await handler({
      body: {
        telegramSignalNotificationsEnabled: true,
        telegramSignalMinScore: 120,
        minExpectedNetPnlPct: 0.25,
        realMaxClusterRiskPct: 2
      }
    } as any, res);

    expect(realSettings.telegramSignalNotificationsEnabled).toBe(true);
    expect(realSettings.telegramSignalMinScore).toBe(95);
    expect(realSettings.minExpectedNetPnlPct).toBe(0.25);
    expect(realSettings.realMaxClusterRiskPct).toBe(2);
    expect(mockCtx.saveSettings).toHaveBeenCalledTimes(1);
    expect(res.jsonData.data.telegramSignalNotificationsEnabled).toBe(true);
  });

  it('requires explicit confirmation for REAL and accepts a confirmed terminal request', async () => {
    const realSettings: any = { tradingMode: 'virtual' };
    const mockCtx: Partial<SettingsRouterContext> = {
      getGlobalSettings: vi.fn().mockReturnValue(realSettings),
      getAutopilotFailedSymbols: vi.fn().mockReturnValue(new Set()),
      getLastSanitizationStatus: vi.fn().mockReturnValue({ sanitized: false }),
      saveSettings: vi.fn()
    };
    const router = createSettingsRouter(mockCtx as SettingsRouterContext);
    const handler = getHandler(router, '/settings/trading-mode', 'post');

    const rejected = createMockRes();
    await handler({ body: { tradingMode: 'real' } } as any, rejected);
    expect(rejected.statusCode).toBe(409);
    expect(realSettings.tradingMode).toBe('virtual');

    const accepted = createMockRes();
    await handler({
      body: { tradingMode: 'real', confirmed: true, confirmationText: 'REAL' }
    } as any, accepted);
    expect(accepted.statusCode).toBe(200);
    expect(realSettings.tradingMode).toBe('real');
  });

  it('rejects enabling WEEX with incomplete credentials before mutating any settings', async () => {
    const realSettings: any = {
      exchangeApiConfig: { exchange: 'weex', apiKey: '', apiSecret: '', password: '', isEnabled: false }
    };
    const mockCtx: Partial<SettingsRouterContext> = {
      getGlobalSettings: vi.fn().mockReturnValue(realSettings),
      getAutopilotFailedSymbols: vi.fn().mockReturnValue(new Set()),
      getLastSanitizationStatus: vi.fn().mockReturnValue({ sanitized: false }),
      saveSettings: vi.fn()
    };
    const handler = getHandler(createSettingsRouter(mockCtx as SettingsRouterContext), '/settings', 'post');
    const res = createMockRes();

    await handler({
      body: {
        exchangeApiConfig: { isEnabled: true, apiKey: 'key', apiSecret: '', password: 'pass' },
        aiMinConfidenceThreshold: 99
      }
    } as any, res);

    expect(res.statusCode).toBe(400);
    expect(res.jsonData.success).toBe(false);
    expect(realSettings.exchangeApiConfig.isEnabled).toBe(false);
    expect(realSettings.aiMinConfidenceThreshold).toBeUndefined();
    expect(mockCtx.saveSettings).not.toHaveBeenCalled();
  });

  it('allows enabling WEEX with masked credentials resolved from durable settings', async () => {
    const realSettings: any = {
      exchangeApiConfig: {
        exchange: 'weex',
        apiKey: 'stored-key',
        apiSecret: 'stored-secret',
        password: 'stored-pass',
        isEnabled: false
      }
    };
    const mockCtx: Partial<SettingsRouterContext> = {
      getGlobalSettings: vi.fn().mockReturnValue(realSettings),
      getAutopilotFailedSymbols: vi.fn().mockReturnValue(new Set()),
      getLastSanitizationStatus: vi.fn().mockReturnValue({ sanitized: false }),
      saveSettings: vi.fn().mockResolvedValue(undefined)
    };
    const handler = getHandler(createSettingsRouter(mockCtx as SettingsRouterContext), '/settings', 'post');
    const res = createMockRes();

    await handler({
      body: {
        exchangeApiConfig: {
          isEnabled: true,
          apiKey: CONFIGURED_SECRET_MASK,
          apiSecret: CONFIGURED_SECRET_MASK,
          password: CONFIGURED_SECRET_MASK
        }
      }
    } as any, res);

    expect(res.statusCode).toBe(200);
    expect(res.jsonData.success).toBe(true);
    expect(realSettings.exchangeApiConfig.isEnabled).toBe(true);
    expect(realSettings.exchangeApiConfig.apiSecret).toBe('stored-secret');
    expect(mockCtx.saveSettings).toHaveBeenCalledTimes(1);
  });

  it('rejects enabling an incompletely configured Telegram bot', async () => {
    const realSettings: any = { telegramBots: [] };
    const mockCtx: Partial<SettingsRouterContext> = {
      getGlobalSettings: vi.fn().mockReturnValue(realSettings),
      getAutopilotFailedSymbols: vi.fn().mockReturnValue(new Set()),
      getLastSanitizationStatus: vi.fn().mockReturnValue({ sanitized: false }),
      saveSettings: vi.fn()
    };
    const handler = getHandler(createSettingsRouter(mockCtx as SettingsRouterContext), '/settings', 'post');
    const res = createMockRes();

    await handler({
      body: { telegramBots: [{ id: '1', botToken: 'token', chatId: '', isEnabled: true }] }
    } as any, res);

    expect(res.statusCode).toBe(400);
    expect(realSettings.telegramBots).toEqual([]);
    expect(mockCtx.saveSettings).not.toHaveBeenCalled();
  });

  it('rolls back all in-memory settings when the durable save rejects', async () => {
    const realSettings: any = {
      isOteEntryEnabled: false,
      aiMinConfidenceThreshold: 60,
      exchangeApiConfig: {
        exchange: 'weex',
        apiKey: 'stored-key',
        apiSecret: 'stored-secret',
        password: 'stored-pass',
        isEnabled: false
      }
    };
    const originalSettings = structuredClone(realSettings);
    const failedSymbols = new Set(['BTCUSDT']);
    const mockCtx: Partial<SettingsRouterContext> = {
      getGlobalSettings: vi.fn().mockReturnValue(realSettings),
      getAutopilotFailedSymbols: vi.fn().mockReturnValue(failedSymbols),
      getLastSanitizationStatus: vi.fn().mockReturnValue({ sanitized: false }),
      saveSettings: vi.fn().mockRejectedValue(new Error('disk full'))
    };
    const handler = getHandler(createSettingsRouter(mockCtx as SettingsRouterContext), '/settings', 'post');
    const res = createMockRes();

    await handler({
      body: {
        isOteEntryEnabled: true,
        aiMinConfidenceThreshold: 99,
        exchangeApiConfig: {
          isEnabled: true,
          apiKey: CONFIGURED_SECRET_MASK,
          apiSecret: CONFIGURED_SECRET_MASK,
          password: CONFIGURED_SECRET_MASK
        }
      }
    } as any, res);

    expect(res.statusCode).toBe(500);
    expect(res.jsonData.success).toBe(false);
    expect(mockCtx.saveSettings).toHaveBeenCalledTimes(1);
    expect(realSettings).toEqual(originalSettings);
    expect(realSettings.isOteEntryEnabled).toBe(false);
    expect(realSettings.exchangeApiConfig.isEnabled).toBe(false);
    expect(failedSymbols).toEqual(new Set(['BTCUSDT']));
  });

  it('restores the previous Telegram bots when their durable save rejects', async () => {
    const realSettings: any = {
      telegramBots: [{ id: '1', name: 'Original', botToken: 'stored-token', chatId: '123', isEnabled: false }]
    };
    const originalBots = structuredClone(realSettings.telegramBots);
    const mockCtx: Partial<SettingsRouterContext> = {
      getGlobalSettings: vi.fn().mockReturnValue(realSettings),
      getLastSanitizationStatus: vi.fn().mockReturnValue({ sanitized: false }),
      saveSettings: vi.fn().mockRejectedValue(new Error('disk full'))
    };
    const handler = getHandler(createSettingsRouter(mockCtx as SettingsRouterContext), '/settings/telegram', 'post');
    const res = createMockRes();

    await handler({
      body: { botToken: CONFIGURED_SECRET_MASK, chatId: CONFIGURED_SECRET_MASK, isEnabled: true }
    } as any, res);

    expect(res.statusCode).toBe(500);
    expect(res.jsonData.success).toBe(false);
    expect(realSettings.telegramBots).toEqual(originalBots);
    expect(mockCtx.saveSettings).toHaveBeenCalledTimes(1);
  });
});

