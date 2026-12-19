import express from 'express';
import type { Request, Response, Router } from 'express';
import ccxt from 'ccxt';
import { sanitizeSettingsForClient, CONFIGURED_SECRET_MASK } from '../utils/settingsSanitizer.ts';
import { normalizeExchangeId, DEFAULT_EXCHANGE, detectExchangeByCredentials } from '../services/activeExchange.ts';
import { sanitizeAllowedSessions, sanitizeBlockedHours } from '../../src/lib/sessionTrading.ts';
import { getUnknownDisabledPatterns } from '../services/marketSignalScanner.ts';
import { resolveRequiredExitLogicVersion } from '../services/exitPolicy.ts';

export interface SettingsRouterContext {
  getGlobalSettings: () => any;
  saveSettings: () => Promise<void> | void;
  getLastSanitizationStatus: () => { sanitized: boolean; reason?: string };
  getCachedDB: () => any;
  setExpertInstructions: (instructions: string, source: string, reason?: string) => void;
  getAutopilotFailedSymbols: () => Set<string>;
  fetchTelegramChatId: (botToken: string) => Promise<{ success: boolean; chatId?: string; name?: string; error?: string }>;
  sendTelegramTestMessage: (botToken: string, chatId: string) => Promise<{ success: boolean; error?: string }>;
  enrichExchangeError: (error: any) => string;
  WEEX_HEADERS?: Record<string, string>;
  getSettingsOptimizerPrompt: (currentSettings: string, message: string) => string;
  runAiGeneration: (params: any) => Promise<any>;
}

const FORBIDDEN_AI_SETTINGS_KEYS = [
  'exchangeApiConfig',
  'telegramBots',
  'tradingMode',
  'realTradingEvidenceGateEnabled',
  'evidenceGateOverride',
  'evidenceGateMinTrades',
  'evidenceGateMinDays',
  'evidenceGateMaxDrawdownPct',
  'staleDataPauseSec',
  'realRiskGuardEnabled',
  'realStartingDepositUsd',
  'realMaxDrawdownPct',
  'realPerTradeRiskPct',
  'evidenceRequiredExitLogicVersion',
  'signalLedgerEnabled',
  'signalLabelerEnabled'
];

export function sanitizeAiSettingsUpdate(updates: any, sourceLabel: string): any {
  if (!updates || typeof updates !== 'object') return updates;
  for (const key of FORBIDDEN_AI_SETTINGS_KEYS) {
    if (key in updates) {
      console.warn(`[AI-SETTINGS GUARD] ИИ (${sourceLabel}) попытался изменить запрещённое поле "${key}" — заблокировано, поле удалено из обновления.`);
      delete updates[key];
    }
  }
  return updates;
}

export function createSettingsRouter(ctx: SettingsRouterContext): Router {
  const router = express.Router();

  // GET /api/settings
  router.get('/settings', (req: Request, res: Response) => {
    const status = ctx.getLastSanitizationStatus();
    res.json({
      success: true,
      data: sanitizeSettingsForClient(ctx.getGlobalSettings()),
      instructionsSanitized: status.sanitized,
      sanitizeReason: status.reason
    });
  });

  // GET /api/ai-chat-settings
  router.get('/ai-chat-settings', (req: Request, res: Response) => {
    const status = ctx.getLastSanitizationStatus();
    res.json({
      success: true,
      data: sanitizeSettingsForClient(ctx.getGlobalSettings()),
      instructionsSanitized: status.sanitized,
      sanitizeReason: status.reason
    });
  });

  // GET /api/settings/instructions-history
  router.get('/settings/instructions-history', (req: Request, res: Response) => {
    const dbData = ctx.getCachedDB();
    res.json({
      success: true,
      history: dbData.aiExpertTraderInstructionsHistory || []
    });
  });

  // POST /api/settings/instructions-rollback
  router.post('/settings/instructions-rollback', (req: Request, res: Response) => {
    const { id } = req.body;
    if (!id) return res.status(400).json({ success: false, error: 'id is required' });
    const dbData = ctx.getCachedDB();
    const history = dbData.aiExpertTraderInstructionsHistory || [];
    const found = history.find((item: any) => item.id === id);
    if (!found) return res.status(404).json({ success: false, error: 'Версия не найдена в истории' });
    ctx.setExpertInstructions(found.instructions, 'USER', `Откат к версии от ${new Date(found.timestamp).toLocaleString()}`);
    const status = ctx.getLastSanitizationStatus();
    res.json({
      success: true,
      message: 'Успешный откат инструкции!',
      data: sanitizeSettingsForClient(ctx.getGlobalSettings()),
      instructionsSanitized: status.sanitized,
      sanitizeReason: status.reason
    });
  });

  // POST /api/telegram/get-chat-id
  router.post('/telegram/get-chat-id', async (req: Request, res: Response) => {
    const { botToken } = req.body;
    if (!botToken) return res.status(400).json({ success: false, error: 'botToken is required' });
    const result = await ctx.fetchTelegramChatId(botToken);
    if (!result.success) {
      return res.json({ success: false, error: result.error });
    }
    res.json({ success: true, chatId: result.chatId, name: result.name });
  });

  // POST /api/settings
  router.post('/settings', async (req: Request, res: Response) => {
    const globalSettings = ctx.getGlobalSettings();
    const autopilotFailedSymbols = ctx.getAutopilotFailedSymbols();
    const previousGlobalSettings = structuredClone(globalSettings);
    const previousFailedSymbols = new Set(autopilotFailedSymbols);
    const {
      telegramBots, discordWebhooks, exchangeApiConfig, btcShockThreshold,
      autopilotAggressiveness, isAiExpertTraderEnabled, aiExpertTraderInterval,
      aiExpertTraderInstructions, aiMinConfidenceThreshold,
      isVolatilityBrakeEnabled, maxVolatilityLimit, fundingShieldLimit,
      dcaMultiplierFactor, isDcaEnabled, timeoutStagnationHours, isEma200FilterEnabled, isFvgAboveFilterEnabled,
      isFvgSupportBelowFilterEnabled, isLiquiditySweepFilterEnabled,
      isLateShortFilterEnabled, allowedTradingDirections, isAutopilotEnabled,
      isSymmetricConfidenceFilterEnabled, isCommitteeConsensusCheckEnabled,
      isOteEntryEnabled
    } = req.body;

    let resolvedExchangeConfig: any;
    if (exchangeApiConfig !== undefined) {
      if (!exchangeApiConfig || typeof exchangeApiConfig !== 'object' || Array.isArray(exchangeApiConfig)) {
        return res.status(400).json({ success: false, error: 'exchangeApiConfig must be an object' });
      }
      if (exchangeApiConfig.isEnabled !== undefined && typeof exchangeApiConfig.isEnabled !== 'boolean') {
        return res.status(400).json({ success: false, error: 'exchangeApiConfig.isEnabled must be boolean' });
      }
      const existingConfig = globalSettings.exchangeApiConfig || {
        exchange: DEFAULT_EXCHANGE,
        apiKey: '',
        apiSecret: '',
        password: '',
        isEnabled: false
      };
      const rawApiKey = exchangeApiConfig.apiKey !== undefined ? String(exchangeApiConfig.apiKey).trim() : undefined;
      const rawApiSecret = exchangeApiConfig.apiSecret !== undefined ? String(exchangeApiConfig.apiSecret).trim() : undefined;
      const rawPassword = exchangeApiConfig.password !== undefined ? String(exchangeApiConfig.password).trim() : undefined;
      const finalApiKey = rawApiKey === CONFIGURED_SECRET_MASK ? existingConfig.apiKey : (rawApiKey ?? existingConfig.apiKey ?? '');
      const finalApiSecret = rawApiSecret === CONFIGURED_SECRET_MASK ? existingConfig.apiSecret : (rawApiSecret ?? existingConfig.apiSecret ?? '');
      const finalPassword = rawPassword === CONFIGURED_SECRET_MASK ? existingConfig.password : (rawPassword ?? existingConfig.password ?? '');
      const isEnabled = exchangeApiConfig.isEnabled ?? existingConfig.isEnabled === true;

      if (isEnabled && (!finalApiKey || !finalApiSecret || !finalPassword)) {
        return res.status(400).json({
          success: false,
          error: 'Нельзя включить интеграцию WEEX без API Key, API Secret и Passphrase. Настройки не сохранены.'
        });
      }
      resolvedExchangeConfig = {
        ...existingConfig,
        ...exchangeApiConfig,
        exchange: normalizeExchangeId(exchangeApiConfig.exchange || existingConfig.exchange),
        apiKey: finalApiKey,
        apiSecret: finalApiSecret,
        password: finalPassword,
        isEnabled
      };
    }

    let resolvedTelegramBots: any[] | undefined;
    if (telegramBots !== undefined) {
      if (!Array.isArray(telegramBots)) {
        return res.status(400).json({ success: false, error: 'telegramBots must be an array' });
      }
      const existingBots = Array.isArray(globalSettings.telegramBots) ? globalSettings.telegramBots : [];
      resolvedTelegramBots = [];
      for (let idx = 0; idx < telegramBots.length; idx++) {
        const bot = telegramBots[idx];
        if (!bot || typeof bot !== 'object' || Array.isArray(bot)) {
          return res.status(400).json({ success: false, error: `telegramBots[${idx}] must be an object` });
        }
        if (bot.isEnabled !== undefined && typeof bot.isEnabled !== 'boolean') {
          return res.status(400).json({ success: false, error: `telegramBots[${idx}].isEnabled must be boolean` });
        }
        const existingBot = existingBots.find((candidate: any) => candidate && candidate.id === bot.id) || existingBots[idx];
        const botToken = bot.botToken === CONFIGURED_SECRET_MASK
          ? (existingBot?.botToken ?? '')
          : String(bot.botToken ?? existingBot?.botToken ?? '').trim();
        const chatId = bot.chatId === CONFIGURED_SECRET_MASK
          ? (existingBot?.chatId ?? '')
          : String(bot.chatId ?? existingBot?.chatId ?? '').trim();
        const isEnabled = bot.isEnabled ?? existingBot?.isEnabled ?? false;
        if (isEnabled && (!botToken || !chatId)) {
          return res.status(400).json({
            success: false,
            error: `Нельзя включить Telegram-бота ${bot.name || bot.id || idx + 1} без Bot Token и Chat ID. Настройки не сохранены.`
          });
        }
        resolvedTelegramBots.push({ ...bot, botToken, chatId, isEnabled });
      }
    }

    if (isAutopilotEnabled !== undefined) {
      globalSettings.isAutopilotEnabled = !!isAutopilotEnabled;
    }
    if (resolvedTelegramBots !== undefined) {
      globalSettings.telegramBots = resolvedTelegramBots;
    }
    if (discordWebhooks) globalSettings.discordWebhooks = discordWebhooks;
    if (resolvedExchangeConfig !== undefined) {
      globalSettings.exchangeApiConfig = resolvedExchangeConfig;
      autopilotFailedSymbols.clear();
    }
    if (btcShockThreshold !== undefined) {
      globalSettings.btcShockThreshold = Number(btcShockThreshold);
    }
    if (aiMinConfidenceThreshold !== undefined) {
      globalSettings.aiMinConfidenceThreshold = Number(aiMinConfidenceThreshold);
    }
    if (isVolatilityBrakeEnabled !== undefined) {
      globalSettings.isVolatilityBrakeEnabled = !!isVolatilityBrakeEnabled;
    }
    if (maxVolatilityLimit !== undefined) {
      globalSettings.maxVolatilityLimit = Number(maxVolatilityLimit);
    }
    if (fundingShieldLimit !== undefined) {
      globalSettings.fundingShieldLimit = Number(fundingShieldLimit);
    }
    if (dcaMultiplierFactor !== undefined) {
      globalSettings.dcaMultiplierFactor = Number(dcaMultiplierFactor);
    }
    if (isDcaEnabled !== undefined) {
      globalSettings.isDcaEnabled = !!isDcaEnabled;
    }
    if (timeoutStagnationHours !== undefined) {
      globalSettings.timeoutStagnationHours = Math.max(1.0, Math.min(24.0, Number(timeoutStagnationHours)));
    }
    if (req.body.maxSpotAllocationPct !== undefined) {
      globalSettings.maxSpotAllocationPct = Number(req.body.maxSpotAllocationPct);
    }
    if (autopilotAggressiveness !== undefined) {
      globalSettings.autopilotAggressiveness = autopilotAggressiveness;
    }
    if (isAiExpertTraderEnabled !== undefined) {
      globalSettings.isAiExpertTraderEnabled = !!isAiExpertTraderEnabled;
    }
    if (aiExpertTraderInterval !== undefined) {
      globalSettings.aiExpertTraderInterval = Number(aiExpertTraderInterval);
    }
    if (aiExpertTraderInstructions !== undefined) {
      ctx.setExpertInstructions(String(aiExpertTraderInstructions), 'USER', 'Ручное изменение пользователем через настройки');
    }
    // Режим PAPER/REAL намеренно не меняется через общий объект настроек.
    // Единственный путь: /settings/trading-mode с явным REAL-подтверждением.
    if (req.body.isAiPartialCloseRealEnabled !== undefined) {
      globalSettings.isAiPartialCloseRealEnabled = !!req.body.isAiPartialCloseRealEnabled;
    }
    if (isEma200FilterEnabled !== undefined) {
      globalSettings.isEma200FilterEnabled = !!isEma200FilterEnabled;
    }
    if (isFvgAboveFilterEnabled !== undefined) {
      globalSettings.isFvgAboveFilterEnabled = !!isFvgAboveFilterEnabled;
    }
    if (isFvgSupportBelowFilterEnabled !== undefined) {
      globalSettings.isFvgSupportBelowFilterEnabled = !!isFvgSupportBelowFilterEnabled;
    }
    if (isLiquiditySweepFilterEnabled !== undefined) {
      globalSettings.isLiquiditySweepFilterEnabled = !!isLiquiditySweepFilterEnabled;
    }
    if (req.body.liquiditySweepWickThreshold !== undefined) {
      globalSettings.liquiditySweepWickThreshold = Number(req.body.liquiditySweepWickThreshold);
    }
    if (isLateShortFilterEnabled !== undefined) {
      globalSettings.isLateShortFilterEnabled = !!isLateShortFilterEnabled;
    }
    if (allowedTradingDirections !== undefined) {
      globalSettings.allowedTradingDirections = allowedTradingDirections;
    }
    if (req.body.activeStrategy !== undefined) {
      globalSettings.activeStrategy = req.body.activeStrategy;
    }
    if (isSymmetricConfidenceFilterEnabled !== undefined) {
      globalSettings.isSymmetricConfidenceFilterEnabled = !!isSymmetricConfidenceFilterEnabled;
    }
    if (isCommitteeConsensusCheckEnabled !== undefined) {
      globalSettings.isCommitteeConsensusCheckEnabled = !!isCommitteeConsensusCheckEnabled;
    }
    if (isOteEntryEnabled !== undefined) {
      globalSettings.isOteEntryEnabled = !!isOteEntryEnabled;
    }
    if (req.body.tradingExecutionMode !== undefined) {
      globalSettings.tradingExecutionMode = req.body.tradingExecutionMode;
    }
    if (req.body.tradingMarketMode !== undefined) {
      globalSettings.tradingMarketMode = req.body.tradingMarketMode;
    }
    if (req.body.isSessionFilterEnabled !== undefined) {
      globalSettings.isSessionFilterEnabled = !!req.body.isSessionFilterEnabled;
    }
    if (req.body.allowedSessions !== undefined) {
      globalSettings.allowedSessions = sanitizeAllowedSessions(req.body.allowedSessions, globalSettings.allowedSessions);
    }
    if (req.body.blockedHoursUtc !== undefined) {
      globalSettings.blockedHoursUtc = sanitizeBlockedHours(req.body.blockedHoursUtc);
    }
    if (req.body.sessionAdaptiveScoreBoost !== undefined) {
      globalSettings.sessionAdaptiveScoreBoost = !!req.body.sessionAdaptiveScoreBoost;
    }
    if (req.body.costModel !== undefined && typeof req.body.costModel === 'object') {
      globalSettings.costModel = {
        feeRatePerSide: typeof req.body.costModel.feeRatePerSide === 'number' ? req.body.costModel.feeRatePerSide : 0.0006,
        slippageRoundTrip: typeof req.body.costModel.slippageRoundTrip === 'number' ? req.body.costModel.slippageRoundTrip : 0.0004,
        version: 2
      };
    }
    if (req.body.slippageTierModelEnabled !== undefined) {
      globalSettings.slippageTierModelEnabled = !!req.body.slippageTierModelEnabled;
    }
    if (req.body.strictLiquidityGate !== undefined) {
      globalSettings.strictLiquidityGate = !!req.body.strictLiquidityGate;
    }
    if (req.body.allowBrowserAiPoller !== undefined) {
      globalSettings.allowBrowserAiPoller = !!req.body.allowBrowserAiPoller;
    }
    if (req.body.realTradingEvidenceGateEnabled !== undefined) {
      globalSettings.realTradingEvidenceGateEnabled = !!req.body.realTradingEvidenceGateEnabled;
    }
    if (req.body.evidenceGateOverride !== undefined) {
      globalSettings.evidenceGateOverride = !!req.body.evidenceGateOverride;
    }
    if (req.body.evidenceGateMinTrades !== undefined) {
      const v = Number(req.body.evidenceGateMinTrades);
      if (Number.isFinite(v) && v >= 20) globalSettings.evidenceGateMinTrades = Math.round(v);
    }
    if (req.body.evidenceGateMinDays !== undefined) {
      const v = Number(req.body.evidenceGateMinDays);
      if (Number.isFinite(v) && v >= 1) globalSettings.evidenceGateMinDays = Number(v.toFixed(1));
    }
    if (req.body.evidenceGateMaxDrawdownPct !== undefined) {
      const v = Number(req.body.evidenceGateMaxDrawdownPct);
      if (Number.isFinite(v) && v >= 1 && v <= 100) globalSettings.evidenceGateMaxDrawdownPct = Number(v.toFixed(1));
    }
    if (req.body.staleDataPauseSec !== undefined) {
      const v = Number(req.body.staleDataPauseSec);
      if (Number.isFinite(v) && v >= 0) globalSettings.staleDataPauseSec = Math.round(v);
    }
    if (req.body.regimeUsesRealBtcCandles !== undefined) {
      globalSettings.regimeUsesRealBtcCandles = !!req.body.regimeUsesRealBtcCandles;
    }
    if (req.body.blockEntriesOnEstimatedFeatures !== undefined) {
      globalSettings.blockEntriesOnEstimatedFeatures = !!req.body.blockEntriesOnEstimatedFeatures;
    }
    if (req.body.modelSideAwareFeatures !== undefined) {
      globalSettings.modelSideAwareFeatures = !!req.body.modelSideAwareFeatures;
    }
    if (req.body.requireModelMaturity !== undefined) {
      globalSettings.requireModelMaturity = !!req.body.requireModelMaturity;
    }
    if (req.body.modelMinSamplesForAdjustment !== undefined) {
      const v = Number(req.body.modelMinSamplesForAdjustment);
      if (Number.isFinite(v) && v >= 1) globalSettings.modelMinSamplesForAdjustment = Math.round(v);
    }
    if (req.body.kbDedupeCap !== undefined) {
      globalSettings.kbDedupeCap = !!req.body.kbDedupeCap;
    }
    if (req.body.btcFreshnessFastLoopEnabled !== undefined) {
      globalSettings.btcFreshnessFastLoopEnabled = !!req.body.btcFreshnessFastLoopEnabled;
    }
    if (req.body.aiDailyBudgetEnabled !== undefined) {
      globalSettings.aiDailyBudgetEnabled = !!req.body.aiDailyBudgetEnabled;
    }
    if (req.body.aiDailyBudgetCalls !== undefined) {
      const v = Number(req.body.aiDailyBudgetCalls);
      if (Number.isFinite(v) && v >= 1 && v <= 10000) globalSettings.aiDailyBudgetCalls = Math.round(v);
    }
    if (req.body.evidenceUsesArchive !== undefined) {
      globalSettings.evidenceUsesArchive = !!req.body.evidenceUsesArchive;
    }
    if (req.body.realRiskGuardEnabled !== undefined) {
      globalSettings.realRiskGuardEnabled = !!req.body.realRiskGuardEnabled;
    }
    if (req.body.realStartingDepositUsd !== undefined) {
      const v = Number(req.body.realStartingDepositUsd);
      if (Number.isFinite(v) && v >= 10 && v <= 1000000) globalSettings.realStartingDepositUsd = Number(v.toFixed(2));
    }
    if (req.body.realMaxDrawdownPct !== undefined) {
      const v = Number(req.body.realMaxDrawdownPct);
      if (Number.isFinite(v) && v >= 0.5 && v <= 50) globalSettings.realMaxDrawdownPct = Number(v.toFixed(2));
    }
    if (req.body.realPerTradeRiskPct !== undefined) {
      const v = Number(req.body.realPerTradeRiskPct);
      if (Number.isFinite(v) && v >= 0.1 && v <= 10) globalSettings.realPerTradeRiskPct = Number(v.toFixed(2));
    }
    if (req.body.evidenceRequiredExitLogicVersion !== undefined) {
      const raw = req.body.evidenceRequiredExitLogicVersion;
      const v = raw === null || raw === '' ? NaN : Number(raw);
      globalSettings.evidenceRequiredExitLogicVersion = resolveRequiredExitLogicVersion({
        evidenceRequiredExitLogicVersion: Number.isFinite(v) && v >= 1 ? Math.floor(v) : null
      });
    }
    if (req.body.signalLedgerEnabled !== undefined) {
      globalSettings.signalLedgerEnabled = !!req.body.signalLedgerEnabled;
    }
    if (req.body.signalLabelerEnabled !== undefined) {
      globalSettings.signalLabelerEnabled = !!req.body.signalLabelerEnabled;
    }
    if (req.body.telegramSignalNotificationsEnabled !== undefined) {
      globalSettings.telegramSignalNotificationsEnabled = !!req.body.telegramSignalNotificationsEnabled;
    }
    if (req.body.telegramSignalMinScore !== undefined) {
      const value = Number(req.body.telegramSignalMinScore);
      if (Number.isFinite(value)) globalSettings.telegramSignalMinScore = Math.min(95, Math.max(50, value));
    }
    if (req.body.minExpectedNetPnlPct !== undefined) {
      const value = Number(req.body.minExpectedNetPnlPct);
      if (Number.isFinite(value)) globalSettings.minExpectedNetPnlPct = Math.min(1000, Math.max(0, value));
    }
    if (req.body.realMaxClusterRiskPct !== undefined) {
      const value = Number(req.body.realMaxClusterRiskPct);
      if (Number.isFinite(value)) globalSettings.realMaxClusterRiskPct = Math.min(100, Math.max(0.1, value));
    }
    if (req.body.disabledPatterns !== undefined && Array.isArray(req.body.disabledPatterns)) {
      const seenPatterns = new Set<string>();
      const cleanedPatterns: string[] = [];
      for (const raw of req.body.disabledPatterns) {
        if (typeof raw !== 'string') continue;
        const trimmed = raw.trim();
        if (!trimmed) continue;
        const key = trimmed.toLowerCase();
        if (!seenPatterns.has(key)) {
          seenPatterns.add(key);
          cleanedPatterns.push(trimmed);
        }
      }
      const unknownPatterns = getUnknownDisabledPatterns(cleanedPatterns);
      if (unknownPatterns.length > 0) {
        console.warn(`[SETTINGS] Unknown pattern(s) in disabledPatterns: ${unknownPatterns.join(', ')}`);
      }
      globalSettings.disabledPatterns = cleanedPatterns;
    }
    const exitFields = [
      'exitTrailingTriggerPct', 'exitTrailingDistancePct', 'exitEnableTrailingStop',
      'exitMinPttpActivationNetPnlPct', 'exitMinPttpPeakNetPnlPct', 'exitPttpTrailingDropPct',
      'exitBypassProfitFloorForPrimaryTp', 'exitBypassProfitFloorForMultiTp',
      'exitMinNormalAutoCloseNetPnlPct', 'exitTimeoutProfitHours', 'exitMinTimeoutProfitNetPnlPct',
      'exitEnableStagnationTimeout', 'exitMaxStagnationPnlPct',
      'trailingStopTriggerPnlPct', 'trailingStopDistancePct', 'enableTrailingStop',
      'minPttpActivationNetPnlPct', 'minPttpPeakNetPnlPct', 'pttpTrailingDropPct',
      'bypassProfitFloorForPrimaryTp', 'bypassProfitFloorForMultiTp',
      'minNormalAutoCloseNetPnlPct', 'timeoutProfitHours', 'minTimeoutProfitNetPnlPct',
      'enableStagnationTimeout', 'maxStagnationPnlPct', 'maxLifetimeHours', 'allowEmergencyMaxLifetime'
    ];
    for (const f of exitFields) {
      if (req.body[f] !== undefined) {
        globalSettings[f] = req.body[f];
      }
    }

    try {
      await ctx.saveSettings();
    } catch {
      for (const key of Object.keys(globalSettings)) delete globalSettings[key];
      Object.assign(globalSettings, previousGlobalSettings);
      autopilotFailedSymbols.clear();
      for (const symbol of previousFailedSymbols) autopilotFailedSymbols.add(symbol);
      return res.status(500).json({ success: false, error: 'Не удалось сохранить настройки. Предыдущее состояние восстановлено.' });
    }
    const status = ctx.getLastSanitizationStatus();
    res.json({
      success: true,
      data: sanitizeSettingsForClient(globalSettings),
      instructionsSanitized: status.sanitized,
      sanitizeReason: status.reason
    });
  });

  // POST /api/settings/reset-model-weights
  router.post('/settings/reset-model-weights', (req: Request, res: Response) => {
    const defaultModelWeights = {
      beta0: -0.5,
      beta1: 1.2,
      beta2: -0.04,
      beta3: 0.8,
      beta4: 0.6,
      beta5: 0.3,
      beta6: 0.5,
      beta7: 0.2,
      beta8: 1.0,
      beta9: 1.5,
      beta10: 0.8,
      beta11: 1.2
    };
    const globalSettings = ctx.getGlobalSettings();
    globalSettings.modelWeights = { ...defaultModelWeights };
    ctx.saveSettings();
    console.log('[MODEL] Weights have been reset to default values via API.');
    res.json({ success: true, message: 'Веса модели успешно сброшены к базовым значениям!', modelWeights: defaultModelWeights });
  });

  // POST /api/settings/trading-mode
  router.post('/settings/trading-mode', async (req: Request, res: Response) => {
    const { tradingMode, confirmed, confirmationText } = req.body;
    const globalSettings = ctx.getGlobalSettings();
    if (tradingMode !== 'virtual' && tradingMode !== 'real') {
      return res.status(400).json({ success: false, error: 'Invalid trading mode' });
    }
    if (tradingMode === 'real' && (confirmed !== true || confirmationText !== 'REAL')) {
      return res.status(409).json({
        success: false,
        error: 'REAL_MODE_EXPLICIT_CONFIRMATION_REQUIRED'
      });
    }
    const previousMode = globalSettings.tradingMode;
    globalSettings.tradingMode = tradingMode;
    try {
      await ctx.saveSettings();
    } catch {
      globalSettings.tradingMode = previousMode;
      return res.status(500).json({ success: false, error: 'Не удалось сохранить режим торговли. Предыдущий режим восстановлен.' });
    }
    console.log(`[SETTINGS] Server trade mode modified dynamically: ${tradingMode}`);
    return res.json({ success: true, data: sanitizeSettingsForClient(globalSettings) });
  });

  // POST /api/settings/failed-symbols/clear
  router.post('/settings/failed-symbols/clear', (req: Request, res: Response) => {
    const autopilotFailedSymbols = ctx.getAutopilotFailedSymbols();
    const globalSettings = ctx.getGlobalSettings();
    autopilotFailedSymbols.clear();
    globalSettings.failedAutopilotSymbols = [];
    ctx.saveSettings();
    res.json({ success: true, data: sanitizeSettingsForClient(globalSettings) });
  });

  // POST /api/settings/failed-symbols/remove
  router.post('/settings/failed-symbols/remove', (req: Request, res: Response) => {
    const { symbol } = req.body;
    const autopilotFailedSymbols = ctx.getAutopilotFailedSymbols();
    const globalSettings = ctx.getGlobalSettings();
    if (symbol) {
      autopilotFailedSymbols.delete(symbol.toUpperCase().trim());
      globalSettings.failedAutopilotSymbols = Array.from(autopilotFailedSymbols);
      ctx.saveSettings();
    }
    res.json({ success: true, data: sanitizeSettingsForClient(globalSettings) });
  });

  // GET /api/settings/telegram
  router.get('/settings/telegram', (req: Request, res: Response) => {
    const globalSettings = ctx.getGlobalSettings();
    const bot = (globalSettings.telegramBots && globalSettings.telegramBots[0]) || { botToken: '', chatId: '', isEnabled: false };
    const sanitizedSettings = sanitizeSettingsForClient(globalSettings);
    const sanitizedBot = (sanitizedSettings.telegramBots && sanitizedSettings.telegramBots[0]) || bot;
    res.json({ success: true, data: sanitizedBot });
  });

  // POST /api/settings/telegram
  router.post('/settings/telegram', async (req: Request, res: Response) => {
    const { botToken, chatId, isEnabled } = req.body;
    if (isEnabled !== undefined && typeof isEnabled !== 'boolean') {
      return res.status(400).json({ success: false, error: 'isEnabled must be boolean' });
    }
    const globalSettings = ctx.getGlobalSettings();
    const existingBot = globalSettings.telegramBots?.[0];
    const resolvedToken = botToken === CONFIGURED_SECRET_MASK
      ? (existingBot?.botToken ?? '')
      : String(botToken ?? existingBot?.botToken ?? '').trim();
    const resolvedChatId = chatId === CONFIGURED_SECRET_MASK
      ? (existingBot?.chatId ?? '')
      : String(chatId ?? existingBot?.chatId ?? '').trim();
    const resolvedEnabled = isEnabled ?? existingBot?.isEnabled ?? false;
    if (resolvedEnabled && (!resolvedToken || !resolvedChatId)) {
      return res.status(400).json({ success: false, error: 'Для включения Telegram необходимы Bot Token и Chat ID' });
    }

    const updatedBot = {
      ...(existingBot || { id: '1', name: 'Bot 1' }),
      botToken: resolvedToken,
      chatId: resolvedChatId,
      isEnabled: resolvedEnabled
    };
    const previousTelegramBots = structuredClone(globalSettings.telegramBots || []);
    globalSettings.telegramBots = [updatedBot, ...(globalSettings.telegramBots || []).slice(1)];
    try {
      await ctx.saveSettings();
    } catch {
      globalSettings.telegramBots = previousTelegramBots;
      return res.status(500).json({ success: false, error: 'Не удалось сохранить настройки Telegram. Предыдущее состояние восстановлено.' });
    }
    const sanitizedSettings = sanitizeSettingsForClient(globalSettings);
    res.json({ success: true, data: sanitizedSettings.telegramBots[0] });
  });

  // POST /api/settings/telegram/test
  router.post('/settings/telegram/test', async (req: Request, res: Response) => {
    let { botToken, chatId } = req.body;
    const globalSettings = ctx.getGlobalSettings();
    const existingBot = globalSettings.telegramBots && globalSettings.telegramBots[0];
    if (botToken === CONFIGURED_SECRET_MASK && existingBot) {
      botToken = existingBot.botToken;
    }
    if (chatId === CONFIGURED_SECRET_MASK && existingBot) {
      chatId = existingBot.chatId;
    }
    const result = await ctx.sendTelegramTestMessage(botToken, chatId);
    if (!result.success) {
      return res.status(400).json({ success: false, error: result.error });
    }
    res.json({ success: true });
  });

  // POST /api/settings/exchange/test
  router.post('/settings/exchange/test', async (req: Request, res: Response) => {
    const exchange = normalizeExchangeId(req.body.exchange);
    let apiKey = req.body.apiKey?.trim();
    let apiSecret = req.body.apiSecret?.trim();
    let password = req.body.password?.trim();
    const existingConfig = ctx.getGlobalSettings().exchangeApiConfig;
    if (apiKey === CONFIGURED_SECRET_MASK && existingConfig) {
      apiKey = existingConfig.apiKey;
    }
    if (apiSecret === CONFIGURED_SECRET_MASK && existingConfig) {
      apiSecret = existingConfig.apiSecret;
    }
    if (password === CONFIGURED_SECRET_MASK && existingConfig) {
      password = existingConfig.password;
    }
    if (!apiKey || !apiSecret || !password) {
      return res.status(400).json({
        success: false,
        error: 'Для WEEX необходимо указать API Key, API Secret и Passphrase'
      });
    }
    try {
      const exClass = (ccxt.pro as any)?.weex || ccxt.weex;
      if (!exClass) {
        return res.json({ success: false, error: 'Биржа не поддерживается' });
      }
      const defaultOptions = { defaultType: 'swap' };
      const client = new exClass({
        apiKey,
        secret: apiSecret,
        password,
        enableRateLimit: true,
        options: defaultOptions,
        headers: ctx.WEEX_HEADERS
      });
      await client.fetchBalance({ type: defaultOptions.defaultType });
      res.json({ success: true, message: 'Успешное подключение к бирже' });
    } catch (error) {
      res.json({ success: false, error: ctx.enrichExchangeError(error) });
    }
  });

  // POST /api/settings/exchange/detect
  router.post('/settings/exchange/detect', async (req: Request, res: Response) => {
    let apiKey = req.body.apiKey?.trim();
    let apiSecret = req.body.apiSecret?.trim();
    let password = req.body.password?.trim();
    const existingConfig = ctx.getGlobalSettings().exchangeApiConfig;
    if (apiKey === CONFIGURED_SECRET_MASK && existingConfig) {
      apiKey = existingConfig.apiKey;
    }
    if (apiSecret === CONFIGURED_SECRET_MASK && existingConfig) {
      apiSecret = existingConfig.apiSecret;
    }
    if (password === CONFIGURED_SECRET_MASK && existingConfig) {
      password = existingConfig.password;
    }

    const result = await detectExchangeByCredentials(
      { apiKey, apiSecret, password },
      { headers: ctx.WEEX_HEADERS }
    );
    res.json(result);
  });

  // POST /api/settings/ai-auditor
  router.post('/settings/ai-auditor', async (req: Request, res: Response) => {
    const { message } = req.body;
    if (!message) {
      return res.status(400).json({ success: false, error: "Сообщение отсутствует." });
    }

    try {
      const globalSettings = ctx.getGlobalSettings();
      const currentSettingsString = JSON.stringify(globalSettings, null, 2);
      const systemPrompt = ctx.getSettingsOptimizerPrompt(currentSettingsString, message);

      const response = await ctx.runAiGeneration({
        priority: 1,
        contents: [
          { role: 'system', parts: [{ text: systemPrompt }] },
          { role: 'user', parts: [{ text: `Обработай команду: "${message}" и выведи СТРОГО JSON с обязательным непустым полем "explanation".` }] }
        ],
        config: {
          responseMimeType: "application/json",
          temperature: 0.3
        }
      });

      let resultJson: any = { explanation: "", updatedSettings: {} };
      if ((response as any)?.isFallback) {
        resultJson.explanation = `ИИ-ревизор временно недоступен (${(response as any).fallbackReason || 'квота/кулдаун'}). Настройки не изменены.`;
      } else if (response && response.text) {
        const rawText = response.text.trim();
        let parsed: any = null;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          const jsonMatch = rawText.match(/\{[\s\S]*\}/);
          if (jsonMatch) {
            try {
              parsed = JSON.parse(jsonMatch[0].trim());
            } catch {}
          }
        }

        if (parsed && typeof parsed === 'object') {
          const explanationCandidate = parsed.explanation || parsed.Explanation || parsed.message || parsed.comment || parsed.analysis || parsed.explanation_ru || parsed.briefing;
          if (explanationCandidate && typeof explanationCandidate === 'string' && explanationCandidate.trim().length > 0) {
            resultJson.explanation = explanationCandidate.trim();
          }

          if (parsed.updatedSettings && typeof parsed.updatedSettings === 'object') {
            resultJson.updatedSettings = parsed.updatedSettings;
          } else {
            const flatSettings: any = {};
            const knownSettingsKeys = [
              'aiMinConfidenceThreshold', 'isVolatilityBrakeEnabled',
              'maxVolatilityLimit', 'fundingShieldLimit', 'dcaMultiplierFactor',
              'autopilotAggressiveness', 'isAiExpertTraderEnabled', 'isAiPartialCloseRealEnabled',
              'aiExpertTraderInstructions'
            ];
            for (const key of knownSettingsKeys) {
              if (parsed[key] !== undefined) {
                flatSettings[key] = parsed[key];
              }
            }
            if (Object.keys(flatSettings).length > 0) {
              resultJson.updatedSettings = flatSettings;
            }
          }
        }

        if (!resultJson.explanation || resultJson.explanation.trim() === "") {
          let cleanStr = rawText;
          if (cleanStr.startsWith('```json')) cleanStr = cleanStr.substring(7);
          else if (cleanStr.startsWith('```')) cleanStr = cleanStr.substring(3);
          if (cleanStr.endsWith('```')) cleanStr = cleanStr.substring(0, cleanStr.length - 3);
          cleanStr = cleanStr.trim();
          resultJson.explanation = cleanStr;
        }
      }

      if (resultJson.updatedSettings) {
        resultJson.updatedSettings = sanitizeAiSettingsUpdate(resultJson.updatedSettings, 'settingsOptimizer');
      }

      if (resultJson.updatedSettings && Object.keys(resultJson.updatedSettings).length > 0) {
        const updates = resultJson.updatedSettings;
        if (updates.aiMinConfidenceThreshold !== undefined) globalSettings.aiMinConfidenceThreshold = Number(updates.aiMinConfidenceThreshold);
        if (updates.isVolatilityBrakeEnabled !== undefined) globalSettings.isVolatilityBrakeEnabled = !!updates.isVolatilityBrakeEnabled;
        if (updates.maxVolatilityLimit !== undefined) globalSettings.maxVolatilityLimit = Number(updates.maxVolatilityLimit);
        if (updates.fundingShieldLimit !== undefined) globalSettings.fundingShieldLimit = Number(updates.fundingShieldLimit);
        if (updates.dcaMultiplierFactor !== undefined) globalSettings.dcaMultiplierFactor = Number(updates.dcaMultiplierFactor);
        if (updates.autopilotAggressiveness !== undefined) globalSettings.autopilotAggressiveness = updates.autopilotAggressiveness;
        if (updates.isAiExpertTraderEnabled !== undefined) globalSettings.isAiExpertTraderEnabled = !!updates.isAiExpertTraderEnabled;
        if (updates.isAiPartialCloseRealEnabled !== undefined) globalSettings.isAiPartialCloseRealEnabled = !!updates.isAiPartialCloseRealEnabled;
        if (updates.aiExpertTraderInstructions !== undefined) {
          ctx.setExpertInstructions(String(updates.aiExpertTraderInstructions), 'AI_CHAT', 'Корректировка ИИ-Ревизором на основе команды пользователя');
        }
        if (updates.isEma200FilterEnabled !== undefined) globalSettings.isEma200FilterEnabled = !!updates.isEma200FilterEnabled;
        if (updates.isFvgAboveFilterEnabled !== undefined) globalSettings.isFvgAboveFilterEnabled = !!updates.isFvgAboveFilterEnabled;
        if (updates.isFvgSupportBelowFilterEnabled !== undefined) globalSettings.isFvgSupportBelowFilterEnabled = !!updates.isFvgSupportBelowFilterEnabled;
        if (updates.isLiquiditySweepFilterEnabled !== undefined) globalSettings.isLiquiditySweepFilterEnabled = !!updates.isLiquiditySweepFilterEnabled;
        if (updates.isLateShortFilterEnabled !== undefined) globalSettings.isLateShortFilterEnabled = !!updates.isLateShortFilterEnabled;
        if (updates.allowedTradingDirections !== undefined && ['SHORT_ONLY', 'LONG_ONLY', 'BOTH'].includes(updates.allowedTradingDirections)) {
          globalSettings.allowedTradingDirections = updates.allowedTradingDirections;
        }
        ctx.saveSettings();
      }

      const status = ctx.getLastSanitizationStatus();
      res.json({
        success: true,
        explanation: resultJson.explanation || "Настройки успешно проанализированы и применены.",
        updatedSettings: sanitizeSettingsForClient(globalSettings),
        instructionsSanitized: status.sanitized,
        sanitizeReason: status.reason
      });
    } catch (err: any) {
      console.error(`[AI-AUDITOR] Error processing request:`, err);
      res.status(500).json({ success: false, error: err.message });
    }
  });

  return router;
}
