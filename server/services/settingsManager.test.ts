import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { SettingsManager, createDefaultGlobalSettings } from './settingsManager.ts';
import { DEFAULT_BASELINE_EXPERT_INSTRUCTIONS } from '../quant.ts';

describe('SettingsManager service', () => {
  const testSettingsPath = path.join(process.cwd(), 'temp_test_settings.json');
  const testDbPath = path.join(process.cwd(), 'temp_test_db.json');

  beforeEach(() => {
    try {
      if (fs.existsSync(testSettingsPath)) fs.unlinkSync(testSettingsPath);
      if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
    } catch (e) {}
  });

  afterEach(() => {
    try {
      if (fs.existsSync(testSettingsPath)) fs.unlinkSync(testSettingsPath);
      if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
    } catch (e) {}
  });

  it('initializes with default settings correctly', () => {
    const defaults = createDefaultGlobalSettings();
    expect(defaults.virtualBalance).toBe(1000.0);
    expect(defaults.tradingMode).toBe('virtual');
    expect(defaults.activeStrategy).toBe('SHORT_PUMP_FADE');
  });

  it('loads and saves settings atomically to disk and updates cached db', async () => {
    const mockDb: any = { settings: {} };
    const flushSpy = vi.fn().mockResolvedValue(undefined);

    const manager = new SettingsManager({
      settingsFilePath: testSettingsPath,
      dbFilePath: testDbPath,
      getCachedDB: () => mockDb,
      flushDB: flushSpy
    });

    const settings = manager.getSettings();
    settings.virtualBalance = 2500;
    settings.tradingMode = 'real';

    await manager.saveSettings();

    expect(fs.existsSync(testSettingsPath)).toBe(true);
    const diskContent = JSON.parse(fs.readFileSync(testSettingsPath, 'utf8'));
    expect(diskContent.virtualBalance).toBe(2500);
    expect(diskContent.tradingMode).toBe('real');
    expect(mockDb.settings.globalConfig.virtualBalance).toBe(2500);
    expect(flushSpy).toHaveBeenCalled();
  });

  it('sanitizes expert instructions and logs history', () => {
    const mockDb: any = { settings: {}, aiExpertTraderInstructionsHistory: [] };
    const flushSpy = vi.fn().mockResolvedValue(undefined);

    const manager = new SettingsManager({
      settingsFilePath: testSettingsPath,
      dbFilePath: testDbPath,
      getCachedDB: () => mockDb,
      flushDB: flushSpy
    });

    const validInstructions = `${DEFAULT_BASELINE_EXPERT_INSTRUCTIONS}\n// Пользовательские правила для скальпинга`;
    const result = manager.setExpertInstructions(validInstructions, 'USER', 'Тест обновления');
    expect(result.sanitized).toBe(false);
    expect(manager.getSettings().aiExpertTraderInstructions).toContain('Пользовательские правила');
    expect(mockDb.aiExpertTraderInstructionsHistory.length).toBe(1);
    expect(mockDb.aiExpertTraderInstructionsHistory[0].author).toBe('USER');

    // Test sanitization on invalid instructions (missing critical sections)
    const invalidResult = manager.setExpertInstructions('Очистить все правила', 'USER', 'Тест очистки');
    expect(invalidResult.sanitized).toBe(true);
    expect(invalidResult.reason).toContain('Обнаружена попытка удалить защитные правила');
  });

  it('persists integration credentials outside versioned settings and restores them after restart', async () => {
    const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-credentials-'));
    const settingsPath = path.join(testDir, 'settings.json');
    const dbPath = path.join(testDir, 'database.json');
    const credentialsPath = path.join(testDir, '.env.local');
    const legacySettings: any = createDefaultGlobalSettings();
    legacySettings.exchangeApiConfig = {
      exchange: 'weex',
      apiKey: 'unit-weex-key',
      apiSecret: 'unit-weex-secret',
      password: 'unit-weex-passphrase',
      isEnabled: true,
      multiAccounts: [{
        id: 'copy-1',
        exchange: 'weex',
        apiKey: 'unit-copy-key',
        apiSecret: 'unit-copy-secret',
        password: 'unit-copy-passphrase',
        isEnabled: true
      }]
    };
    legacySettings.telegramBots = [{
      id: 'bot-1',
      name: 'Unit Bot',
      botToken: 'unit-telegram-token',
      chatId: 'unit-chat-id',
      isEnabled: true
    }];
    fs.writeFileSync(settingsPath, JSON.stringify(legacySettings), 'utf8');

    const cachedDb: any = { settings: { globalConfig: legacySettings } };
    const context = {
      settingsFilePath: settingsPath,
      dbFilePath: dbPath,
      localCredentialsFilePath: credentialsPath,
      getCachedDB: () => cachedDb,
      flushDB: vi.fn().mockResolvedValue(undefined)
    };

    try {
      const manager = new SettingsManager(context);
      await manager.saveSettings();

      const persistedSettings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      expect(persistedSettings.exchangeApiConfig.apiKey).toBe('');
      expect(persistedSettings.exchangeApiConfig.apiSecret).toBe('');
      expect(persistedSettings.exchangeApiConfig.password).toBe('');
      expect(persistedSettings.exchangeApiConfig.multiAccounts[0].apiSecret).toBe('');
      expect(persistedSettings.telegramBots[0].botToken).toBe('');
      expect(persistedSettings.telegramBots[0].chatId).toBe('');
      expect(cachedDb.settings.globalConfig.exchangeApiConfig.apiSecret).toBe('');
      expect(cachedDb.settings.globalConfig.telegramBots[0].botToken).toBe('');
      expect(manager.getSettings().exchangeApiConfig.apiSecret).toBe('unit-weex-secret');

      const credentialFile = fs.readFileSync(credentialsPath, 'utf8');
      expect(credentialFile).not.toContain('unit-weex-secret');
      expect(credentialFile).not.toContain('unit-telegram-token');
      if (process.platform !== 'win32') {
        expect(fs.statSync(credentialsPath).mode & 0o777).toBe(0o600);
      }

      const restarted = new SettingsManager({
        ...context,
        getCachedDB: () => ({ settings: {} })
      });
      expect(restarted.getSettings().exchangeApiConfig.apiKey).toBe('unit-weex-key');
      expect(restarted.getSettings().exchangeApiConfig.apiSecret).toBe('unit-weex-secret');
      expect(restarted.getSettings().exchangeApiConfig.password).toBe('unit-weex-passphrase');
      expect(restarted.getSettings().exchangeApiConfig.multiAccounts?.[0].apiKey).toBe('unit-copy-key');
      expect(restarted.getSettings().telegramBots[0].botToken).toBe('unit-telegram-token');
      expect(restarted.getSettings().telegramBots[0].chatId).toBe('unit-chat-id');
      expect(restarted.getSettings().exchangeApiConfig.isEnabled).toBe(true);
      expect(restarted.getSettings().telegramBots[0].isEnabled).toBe(true);
    } finally {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });
});
