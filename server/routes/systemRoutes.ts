import express from 'express';
import type { Request, Response, Router } from 'express';
import { getAuthMode, validateApiKey } from '../middleware/auth.ts';
import { DirectionalMemoryAnalyticsService } from '../services/directionalMemoryAnalyticsService.ts';
import { sanitizeSettingsForClient } from '../utils/settingsSanitizer.ts';
import { getCurrentSessionInfo, calculateSessionStats, calculateHourlyStats, TRADING_SESSIONS } from '../services/sessionTradingService.ts';
import { buildExitPolicyConfig } from '../services/virtualTradeEngine.ts';
import { getCostModel } from '../services/costModel.ts';
import { buildEvidenceReport } from '../services/evidenceReport.ts';
import { evaluateEvidenceGate } from '../services/evidenceGate.ts';
import { resolveEvidenceTrades } from '../services/tradeArchive.ts';
import { isEntryPaused, getMarketDataFreshness } from '../services/entryGate.ts';
import { getLastLoopTickTimes } from '../services/heartbeatService.ts';
import { getAllLearningCells } from '../services/learningCellService.ts';
import { loadExpertInstructionsHistory } from '../services/selfLearningGuard.ts';
import { aiGatewayService } from '../services/aiOrchestrator.ts';
import { SCANNER_PATTERN_NAMES, getUnknownDisabledPatterns } from '../services/marketSignalScanner.ts';
import { EXIT_LOGIC_VERSION, resolveRequiredExitLogicVersion } from '../services/exitPolicy.ts';
import { hasOpenOrUnresolvedRealExposure } from '../services/realRiskGuard.ts';
import { isKnowledgeRuleActive } from '../../src/lib/knowledgeRuleLifecycle.ts';
import type { ExchangePingHealth } from '../services/exchangeExecutionService.ts';
import type { HttpObservabilitySnapshot } from '../services/httpObservabilityService.ts';
import { buildEcosystemConsistencyReport } from '../services/ecosystemConsistencyService.ts';
import { buildCohortPerformanceReport } from '../services/cohortPerformanceAnalytics.ts';

export function getNextGeminiQuotaResetUtc(nowMs: number = Date.now()): string {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  });
  const partsToObj = (ms: number) => {
    const parts = fmt.formatToParts(new Date(ms));
    const map: Record<string, number> = {};
    for (const p of parts) {
      if (p.type !== 'literal') map[p.type] = Number(p.value);
    }
    return {
      year: map.year,
      month: map.month,
      day: map.day,
      hour: map.hour === 24 ? 0 : map.hour,
      minute: map.minute,
      second: map.second
    };
  };
  const cur = partsToObj(nowMs);
  const targetDayUtc = Date.UTC(cur.year, cur.month - 1, cur.day + 1, 0, 0, 0, 0);
  let candidate = targetDayUtc + 8 * 3600_000;
  for (let i = 0; i < 3; i++) {
    const p = partsToObj(candidate);
    const representedUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0);
    const diff = targetDayUtc - representedUtc;
    if (diff === 0) break;
    candidate += diff;
  }
  return new Date(candidate).toISOString();
}

export interface SystemRouterContext {
  getVirtualTrades: () => any[];
  getKnowledgeBase: () => any[];
  getGlobalSettings: () => any;
  getCachedDB: () => any;
  requestDBSave: () => void;
  streamEmitter: { emit: (event: string, ...args: any[]) => boolean };
  queryStructuredLogs: (params: { limit: number; offset: number; component?: string; level?: string }) => any;
  getCurrentExchangePingMs: () => number | null;
  getExchangePingHistory: () => any[];
  getExchangePingHealth?: () => ExchangePingHealth;
  getHttpObservability?: () => HttpObservabilitySnapshot;
  getProlivPeaks: () => any[];
  getAiCommitteeCache: () => Record<string, any>;
  getSignalsCache: () => any;
  getPendingFrontendAiTasks: () => any[];
  setPendingFrontendAiTasks: (tasks: any[]) => void;
  resolvePendingAiTask?: (id: string, result: any, error?: string) => boolean;
  onInjectTestSignal?: (signal: any) => void;
  getDatabaseRevision?: () => number;
  getEventLoopLagMs?: () => number;
  getWatchdogStatus?: () => any;
  getServerStartTime?: () => number;
  getLatencyInfo?: () => {
    weexLatencyMs: number;
    weexStatus?: 'online' | 'degraded' | 'offline';
  };
  getGlobalCcxtTickers?: () => Record<string, any>;
  getGlobalTrueOhlcv?: () => Record<string, any>;
  getApiHealth?: () => Record<string, any>;
  getAiGatewayHealth?: () => {
    model?: string;
    serverKeyConfigured: boolean;
    geminiKeyConfigured: boolean;
    deepseekKeyConfigured: boolean;
    lastSuccessAt: number | null;
    aiFallbackCountTotal: number;
    aiFallbackCountLastHour: number;
    cooldownUntil?: number | null;
    cooldownActive?: boolean;
    lastError?: {
      status: number | null;
      code: string;
      message: string;
      model: string;
      at: number;
    } | null;
    errorCounts24h?: Record<string, number>;
    dailyBudget?: any;
  };
  setExpertInstructions?: (instructions: string, source: string, reason?: string) => any;
  saveSettings?: () => any;
  getRealRiskHealth?: (openRealTrades: any[], nowTs?: number) => any;
  rearmRealRiskGuard?: (confirmToken: string, nowTs?: number) => { ok: boolean; error?: string; state: any };
}

export function createSystemRouter(ctx: SystemRouterContext): Router {
  const router = express.Router();

  const getRuntimeSnapshot = () => {
    const memory = process.memoryUsage();
    return {
      nodeVersion: process.version,
      processUptimeSec: Math.floor(process.uptime()),
      eventLoopLagMs: ctx.getEventLoopLagMs ? ctx.getEventLoopLagMs() : 0,
      databaseRevision: ctx.getDatabaseRevision ? ctx.getDatabaseRevision() : 0,
      memoryBytes: {
        rss: memory.rss,
        heapUsed: memory.heapUsed,
        heapTotal: memory.heapTotal,
        external: memory.external
      }
    };
  };

  // GET /api/health
  router.get('/health', (req: Request, res: Response) => {
    res.json({ success: true, status: 'ok', timestamp: new Date().toISOString() });
  });

  // GET /api/ping (Ultra-lightweight ping for RTT latency measurement or info)
  router.get('/ping', (req: Request, res: Response) => {
    if (req.query.info === '1') {
      const latencyInfo = ctx.getLatencyInfo?.();
      return res.json({
        success: true,
        serverTime: Date.now(),
        weexLatency: latencyInfo?.weexLatencyMs ?? 0,
        weexStatus: latencyInfo?.weexStatus ?? 'offline'
      });
    }
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.status(200).send('pong');
  });

  // GET /api/pipeline-audit (Automated Pipeline Self-Diagnostics)
  router.get('/pipeline-audit', (req: Request, res: Response) => {
    try {
      const signalsCache = ctx.getSignalsCache();
      const allSignals = signalsCache?.data || [];
      const activeSignals = allSignals.filter((s: any) => s.signal && s.signal !== 'NEUTRAL');
      const shorts = allSignals.filter((s: any) => s.signal === 'SHORT');
      const longs = allSignals.filter((s: any) => s.signal === 'LONG');
      const withTrace = activeSignals.filter((s: any) => s.decisionTrace);

      const virtualTrades = ctx.getVirtualTrades();
      const directionalStats = DirectionalMemoryAnalyticsService.generateSplitMemoryReport(virtualTrades);
      const latencies = ctx.getLatencyInfo ? ctx.getLatencyInfo() : {
        weexLatencyMs: 0
      };

      const exchangePing = ctx.getExchangePingHealth ? ctx.getExchangePingHealth() : null;
      const offlineOrTestMode = process.env.OFFLINE_MODE === '1' || process.env.TEST_MODE === '1';
      const connectivityStatus = offlineOrTestMode
        ? 'OFFLINE_TEST_MODE'
        : !exchangePing
          ? 'UNKNOWN'
          : exchangePing.status === 'HEALTHY'
            ? 'ONLINE'
            : exchangePing.status;

      const ecosystemConsistency = buildEcosystemConsistencyReport(ctx.getCachedDB(), { maxIssues: 100 });

      const audit = {
        timestamp: new Date().toISOString(),
        pipelineStatus: ecosystemConsistency.summary.errors > 0
          ? 'DEGRADED'
          : activeSignals.length > 0 ? 'HEALTHY' : 'STANDBY',
        connectivity: {
          status: connectivityStatus,
          weexLatencyMs: latencies.weexLatencyMs,
          currentPingMs: ctx.getCurrentExchangePingMs(),
          exchangePing
        },
        marketScanner: {
          totalTrackedSymbols: allSignals.length,
          activeSignalsCount: activeSignals.length,
          shortSignalsCount: shorts.length,
          longSignalsCount: longs.length,
          marketRegime: signalsCache?.marketRegime || 'NEUTRAL',
          signalsWithTraceCount: withTrace.length
        },
        consensusEngine: {
          cachedVerdictsCount: Object.keys(ctx.getAiCommitteeCache() || {}).length,
          agentDynamicWeights: Object.keys(directionalStats.agentStats || {}).reduce((acc: any, k) => {
            acc[k] = directionalStats.agentStats[k].dynamicWeight;
            return acc;
          }, {})
        },
        directionalMemory: {
          shortFutures: {
            totalTrades: directionalStats.shortFutures.totalTrades,
            winRate: directionalStats.shortFutures.winRate,
            pnlUsd: directionalStats.shortFutures.totalPnlUsd,
            profitFactor: directionalStats.shortFutures.profitFactor
          },
          longFutures: {
            totalTrades: directionalStats.longFutures.totalTrades,
            winRate: directionalStats.longFutures.winRate,
            pnlUsd: directionalStats.longFutures.totalPnlUsd,
            profitFactor: directionalStats.longFutures.profitFactor
          }
        },
        knowledgeBase: {
          activeRules: ctx.getKnowledgeBase().filter(isKnowledgeRuleActive).length,
          totalRules: ctx.getKnowledgeBase().length
        },
        dataConsistency: {
          status: ecosystemConsistency.status,
          coverage: ecosystemConsistency.coverage,
          stateRevision: ecosystemConsistency.stateRevision,
          summary: ecosystemConsistency.summary
        }
      };

      res.json({ success: true, audit });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // GET /api/analytics/cohort-performance (read-only cohort NET and cost-sensitivity analytics)
  router.get('/analytics/cohort-performance', (req: Request, res: Response) => {
    try {
      const report = buildCohortPerformanceReport(ctx.getVirtualTrades());
      res.json({ success: true, data: report });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // GET /api/system/ecosystem-consistency (read-only cross-section lineage audit)
  router.get('/system/ecosystem-consistency', (req: Request, res: Response) => {
    try {
      const report = buildEcosystemConsistencyReport(ctx.getCachedDB(), { maxIssues: 100 });
      res.json({ success: true, data: report });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // GET /api/auth-audit-stats
  router.get('/auth-audit-stats', (req: Request, res: Response) => {
    res.json({ success: true, data: { authMode: getAuthMode(), apiAccessKeyConfigured: !!process.env.API_ACCESS_KEY } });
  });

  // GET /api/system/status
  router.get('/system/status', (req: Request, res: Response) => {
    const headerKey = (req.headers['x-api-key'] as string) || (req.headers['authorization'] as string)?.replace('Bearer ', '');
    const cookieKey = (req as any).cookies?.auth_token;
    const keyToValidate = headerKey || cookieKey;
    const isAuthenticated = keyToValidate && validateApiKey(keyToValidate);

    if (!isAuthenticated && getAuthMode() !== 'disabled') {
      return res.json({
        success: true,
        status: 'ONLINE',
        timestamp: new Date().toISOString()
      });
    }

    const virtualTrades = ctx.getVirtualTrades();
    const activeCount = Array.isArray((globalThis as any).paperTrades)
      ? (globalThis as any).paperTrades.filter((t: any) => t.status === 'OPEN').length
      : (Array.isArray(virtualTrades) ? virtualTrades.filter(t => t.status === 'OPEN').length : 0);

    const signalsCache = ctx.getSignalsCache();
    const serverStartTime = ctx.getServerStartTime ? ctx.getServerStartTime() : ((globalThis as any).SERVER_START_TIME || Date.now());
    const latencies = ctx.getLatencyInfo ? ctx.getLatencyInfo() : {
      weexLatencyMs: 0
    };
    const aiHealth = ctx.getAiGatewayHealth ? ctx.getAiGatewayHealth() : null;
    const budgetExhausted = Boolean(aiHealth?.dailyBudget?.enabled && aiHealth.dailyBudget.usedTotal >= aiHealth.dailyBudget.limit);
    const aiFallbackActive = aiHealth
      ? Boolean(!aiHealth.serverKeyConfigured || aiHealth.cooldownActive || budgetExhausted)
      : !Boolean(process.env.GEMINI_API_KEY || process.env.VITE_GEMINI_API_KEY);
    const aiFallbackReason = !aiFallbackActive
      ? null
      : !aiHealth
        ? 'NO_SERVER_KEY'
        : !aiHealth.serverKeyConfigured
          ? 'NO_SERVER_KEY'
          : aiHealth.cooldownActive
            ? (aiHealth.lastError?.status === 429 ? 'QUOTA_429' : (aiHealth.lastError?.code || 'COOLDOWN_ACTIVE'))
            : budgetExhausted
              ? 'DAILY_BUDGET_EXHAUSTED'
              : 'DEGRADED';

    res.json({
      success: true,
      status: 'ONLINE',
      timestamp: new Date().toISOString(),
      serverUptime: (Date.now() - serverStartTime) / 1000,
      uptimeSec: Math.floor(process.uptime()),
      authMode: getAuthMode(),
      databaseRevision: ctx.getDatabaseRevision ? ctx.getDatabaseRevision() : 0,
      eventLoopLagMs: ctx.getEventLoopLagMs ? ctx.getEventLoopLagMs() : 0,
      aiFallbackActive,
      aiFallbackReason,
      realTradingEnabled: process.env.ENABLE_REAL_TRADING === 'true',
      activePositionsCount: activeCount,
      signalsCount: signalsCache?.data?.length || 0,
      weexLatencyMs: latencies.weexLatencyMs,
      exchangePing: ctx.getExchangePingHealth ? ctx.getExchangePingHealth() : null,
      runtime: getRuntimeSnapshot(),
      http: ctx.getHttpObservability ? ctx.getHttpObservability() : null,
      wsLatenciesMs: {
        weex: latencies.weexLatencyMs
      }
    });
  });

  // GET /api/system/quant-metrics
  router.get('/system/quant-metrics', (req: Request, res: Response) => {
    res.json({
      success: true,
      eventLoopLagMs: ctx.getEventLoopLagMs ? ctx.getEventLoopLagMs() : 0,
      watchdogStatus: ctx.getWatchdogStatus ? ctx.getWatchdogStatus() : {}
    });
  });

  // GET /api/telemetry/ping
  router.get('/telemetry/ping', (req: Request, res: Response) => {
    const virtualTrades = ctx.getVirtualTrades();
    const aiKnowledgeBase = ctx.getKnowledgeBase();
    const globalSettings = ctx.getGlobalSettings();
    const signalsCache = ctx.getSignalsCache();
    const aiCommitteeCache = ctx.getAiCommitteeCache();

    const activeVirtualCount = virtualTrades.filter(t => t.status === 'OPEN').length;
    const activeRulesCount = aiKnowledgeBase.filter(isKnowledgeRuleActive).length;
    const archivedRulesCount = aiKnowledgeBase.filter(r => r.isArchived).length;
    const totalCachedVerdicts = Object.keys(aiCommitteeCache || {}).length;
    const totalSignalsCount = signalsCache?.data?.length || 0;
    const nonNeutralSignalsCount = signalsCache?.data ? signalsCache.data.filter((s: any) => s.signal !== 'NEUTRAL').length : 0;

    res.json({
      success: true,
      currentPingMs: ctx.getCurrentExchangePingMs(),
      exchangePing: ctx.getExchangePingHealth ? ctx.getExchangePingHealth() : null,
      history: ctx.getExchangePingHistory(),
      agents: [
        {
          id: "scanner",
          name: "ИИ-Сканер (Scanner Agent)",
          description: "Охотник за Пампами: мониторит WebSocket-фиды бирж, выявляет шпилеобразные сквизы и параболический рост.",
          status: "АКТИВЕН",
          details: `Потоковое сканирование. Найдено активных сигналов: ${totalSignalsCount} (в фильтре: ${nonNeutralSignalsCount})`
        },
        {
          id: "risk_manager",
          name: "Риск-менеджер (Risk Manager)",
          description: "Контроль позиций, адаптивный расчет ATR для сеток ордеров, управление DCA шагами и плечами.",
          status: activeVirtualCount > 0 ? "КООРДИНИРУЕТ" : "НАБЛЮДЕНИЕ",
          details: `Активных сделок в наблюдении: ${activeVirtualCount} (Всего в истории: ${virtualTrades.length})`
        },
        {
          id: "committee",
          name: "ИИ-Консенсус (Consensus Committee)",
          description: "Независимые HUNTER и BEAR оценивают вход, COMMITTEE выступает единым финальным арбитром; остальные роли работают в наблюдательном и управляющем контурах.",
          status: "АКТИВЕН",
          details: `Скоррелировано вердиктов ИИ в кэше: ${totalCachedVerdicts}. Готов к валидации сигналов.`
        },
        {
          id: "archiver",
          name: "ИИ-Архивариус (Archiver)",
          description: "Дистиллятор базы знаний. Анализирует PnL сигналов и отправляет малоэффективные правила в архив.",
          status: "АКТИВЕН",
          details: `Активных правил на рынке: ${activeRulesCount} (В архиве на ретесте: ${archivedRulesCount})`
        },
        {
          id: "ai_expert",
          name: "ИИ-Эксперт (AI Expert Adviser)",
          description: "Автопилот корректировок: оценивает рыночный контекст для подтяжки TakeProfit/StopLoss на лету.",
          status: globalSettings.isAiExpertTraderEnabled ? "АКТИВЕН" : "ОЖИДАНИЕ",
          details: globalSettings.isAiExpertTraderEnabled ? "Включен автоматический экспертный трейдинг." : "Режим ручного подтверждения рекомендаций."
        }
      ]
    });
  });

  // GET /api/logs/structured
  router.get('/logs/structured', (req: Request, res: Response) => {
    try {
      const limit = parseInt(req.query.limit as string) || 100;
      const offset = parseInt(req.query.offset as string) || 0;
      const component = req.query.component as string;
      const level = req.query.level as string;

      const result = ctx.queryStructuredLogs({ limit, offset, component, level });
      res.json({
        success: true,
        ...result
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // GET /api/database/export
  router.get('/database/export', (req: Request, res: Response) => {
    try {
      const data = ctx.getCachedDB() || {};
      const exportData = {
        ...data,
        settings: data.settings ? sanitizeSettingsForClient(data.settings) : data.settings
      };
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', 'attachment; filename=crypto-ai-agent-db-backup.json');
      res.json(exportData);
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // GET /api/proliv-peaks
  router.get('/proliv-peaks', (req: Request, res: Response) => {
    res.json({ success: true, data: ctx.getProlivPeaks() });
  });

  // DELETE /api/proliv-peaks/:id
  router.delete('/proliv-peaks/:id', (req: Request, res: Response) => {
    const { id } = req.params;
    const peaks = ctx.getProlivPeaks();
    const index = peaks.findIndex(p => p.id === id);
    if (index !== -1) {
      peaks.splice(index, 1);
      const dbData = ctx.getCachedDB();
      dbData.prolivPeaks = peaks;
      ctx.requestDBSave();
      ctx.streamEmitter.emit('signals_updated');
      return res.json({ success: true, message: 'Peak removed successfully', data: peaks });
    }
    res.status(404).json({ success: false, error: 'Peak not found' });
  });

  // DELETE /api/peaks/:id (alias)
  router.delete('/peaks/:id', (req: Request, res: Response) => {
    const { id } = req.params;
    const peaks = ctx.getProlivPeaks();
    const index = peaks.findIndex(p => p.id === id);
    if (index !== -1) {
      peaks.splice(index, 1);
      const dbData = ctx.getCachedDB();
      dbData.prolivPeaks = peaks;
      ctx.requestDBSave();
      ctx.streamEmitter.emit('signals_updated');
      return res.json({ success: true, message: 'Peak removed successfully', data: peaks });
    }
    res.status(404).json({ success: false, error: 'Peak not found' });
  });

  // GET /api/retrospective
  router.get('/retrospective', (req: Request, res: Response) => {
    try {
      const dbData = ctx.getCachedDB();
      res.json({ success: true, data: dbData.retrospectiveMemory || [] });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // DELETE /api/retrospective/:id
  router.delete('/retrospective/:id', (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const dbData = ctx.getCachedDB();
      if (dbData.retrospectiveMemory) {
        const idx = dbData.retrospectiveMemory.findIndex((m: any) => m.id === id);
        if (idx !== -1) {
          dbData.retrospectiveMemory.splice(idx, 1);
          ctx.requestDBSave();
          ctx.streamEmitter.emit('signals_updated');
          return res.json({ success: true, data: dbData.retrospectiveMemory });
        }
      }
      res.status(404).json({ success: false, error: 'Разбор сделки не найден' });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // GET /api/debug-env
  router.get('/debug-env', (req: Request, res: Response) => {
    const hasGemini = !!(process.env.GEMINI_API_KEY || process.env.VITE_GEMINI_API_KEY);
    const hasDeepseek = !!process.env.DEEPSEEK_API_KEY;
    const offlineMode = process.env.OFFLINE_MODE === '1';
    res.json({
      success: true,
      hasGemini,
      hasDeepseek,
      offlineMode,
      nodeEnv: process.env.NODE_ENV
    });
  });

  // GET /api/ai-tasks/pending и POST /api/ai-tasks/complete
  // Дубликаты удалены в рамках T1.5. Каноническая валидированная реализация объявлена в server/routes/aiRoutes.ts.

  // Канонический POST /api/debug/inject-test-signal объявлен в server/routes/debugRoutes.ts.

  // GET /api/analytics/sessions
  router.get('/analytics/sessions', (req: Request, res: Response) => {
    try {
      const virtualTrades = ctx.getVirtualTrades() || [];
      const currentSession = getCurrentSessionInfo();
      const sessions = calculateSessionStats(virtualTrades);
      const hourly = calculateHourlyStats(virtualTrades);
      const globalSettings = ctx.getGlobalSettings() || {};

      res.json({
        success: true,
        currentSession,
        sessions,
        hourly,
        sessionConfig: {
          isSessionFilterEnabled: !!globalSettings.isSessionFilterEnabled,
          allowedSessions: globalSettings.allowedSessions || ['ASIAN', 'LONDON', 'OVERLAP_LONDON_NY', 'NEW_YORK', 'PACIFIC_OFF_HOURS'],
          blockedHoursUtc: globalSettings.blockedHoursUtc || [],
          sessionAdaptiveScoreBoost: !!globalSettings.sessionAdaptiveScoreBoost
        }
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // GET /api/system/effective-config (and GET /api/effective-config)
  const handleEffectiveConfig = (req: Request, res: Response) => {
    try {
      const globalSettings = ctx.getGlobalSettings() || {};
      const exitPolicy = buildExitPolicyConfig(globalSettings, { isMultiTp: true, tpStages: [] });
      const costModel = getCostModel(globalSettings);

      const flags = {
        regimeUsesRealBtcCandles: !!globalSettings.regimeUsesRealBtcCandles,
        blockEntriesOnEstimatedFeatures: !!globalSettings.blockEntriesOnEstimatedFeatures,
        modelSideAwareFeatures: !!globalSettings.modelSideAwareFeatures,
        requireModelMaturity: !!globalSettings.requireModelMaturity,
        modelMinSamplesForAdjustment: Number(globalSettings.modelMinSamplesForAdjustment) || 100,
        strictLiquidityGate: !!globalSettings.strictLiquidityGate,
        slippageTierModelEnabled: !!globalSettings.slippageTierModelEnabled,
        allowBrowserAiPoller: !!globalSettings.allowBrowserAiPoller,
        realTradingEvidenceGateEnabled: globalSettings.realTradingEvidenceGateEnabled !== false,
        evidenceGateOverride: globalSettings.evidenceGateOverride === true,
        evidenceGateMinTrades: Number(globalSettings.evidenceGateMinTrades) || 150,
        evidenceGateMinDays: Number(globalSettings.evidenceGateMinDays) || 14,
        evidenceGateMaxDrawdownPct: Number(globalSettings.evidenceGateMaxDrawdownPct) || 15,
        staleDataPauseSec: typeof globalSettings.staleDataPauseSec === 'number' ? globalSettings.staleDataPauseSec : 300,
        exchangeWsObserveOnly: !!globalSettings.exchangeWsObserveOnly,
        btcFreshnessFastLoopEnabled: !!globalSettings.btcFreshnessFastLoopEnabled,
        aiDailyBudgetEnabled: !!globalSettings.aiDailyBudgetEnabled,
        aiDailyBudgetCalls: Number(globalSettings.aiDailyBudgetCalls) || 20,
        evidenceUsesArchive: !!globalSettings.evidenceUsesArchive,
        evidenceRequiredExitLogicVersion: resolveRequiredExitLogicVersion(globalSettings),
        realRiskGuardEnabled: globalSettings.realRiskGuardEnabled !== false,
        disabledPatterns: Array.isArray(globalSettings.disabledPatterns) ? globalSettings.disabledPatterns : []
      };

      const versions = {
        featuresVersion: globalSettings.modelSideAwareFeatures ? 2 : 1,
        costModelVersion: costModel.version || 2,
        exitLogicVersion: EXIT_LOGIC_VERSION
      };

      res.json({
        success: true,
        exitPolicy,
        costModel,
        flags,
        versions
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  };

  router.get('/system/effective-config', handleEffectiveConfig);
  router.get('/effective-config', handleEffectiveConfig);

  // T7.2: GET /api/system/evidence-report
  router.get('/system/evidence-report', (req: Request, res: Response) => {
    try {
      const virtualTrades = ctx.getVirtualTrades() || [];
      const globalSettings = ctx.getGlobalSettings() || {};
      const writeSnapshot = req.query.snapshot !== '0';
      const report = buildEvidenceReport(
        virtualTrades,
        globalSettings,
        getAllLearningCells(),
        { writeSnapshot }
      );
      res.json({
        success: true,
        report,
        ...report
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || String(err) });
    }
  });

  // T7.3: GET /api/system/health (read-only unified health panel)
  router.get('/system/health', (req: Request, res: Response) => {
    try {
      const now = Date.now();
      const virtualTrades = ctx.getVirtualTrades() || [];
      const globalSettings = ctx.getGlobalSettings() || {};
      const signalsCache = ctx.getSignalsCache() || {};
      const tickTimes = getLastLoopTickTimes();

      const gateDeps = {
        getGlobalTrueOhlcv: ctx.getGlobalTrueOhlcv,
        getGlobalSettings: () => globalSettings,
        getGlobalCcxtTickers: ctx.getGlobalCcxtTickers,
        getApiHealth: ctx.getApiHealth,
        silent: true
      };

      const entryGate = isEntryPaused(now, gateDeps);
      const freshness = getMarketDataFreshness(now, gateDeps);
      const signalScanTs = typeof signalsCache?.lastUpdated === 'number' && signalsCache.lastUpdated > 0
        ? signalsCache.lastUpdated
        : null;
      const signalScanAgeSec = signalScanTs !== null ? Math.max(0, Math.round((now - signalScanTs) / 1000)) : null;
      const autopilotTickAgeSec = tickTimes.autopilot > 0 ? Math.max(0, Math.round((now - tickTimes.autopilot) / 1000)) : null;
      const watchdogTickAgeSec = tickTimes.watchdog > 0 ? Math.max(0, Math.round((now - tickTimes.watchdog) / 1000)) : null;
      const heartbeatTickAgeSec = tickTimes.heartbeat > 0 ? Math.max(0, Math.round((now - tickTimes.heartbeat) / 1000)) : null;

      const aiHealth = ctx.getAiGatewayHealth
        ? ctx.getAiGatewayHealth()
        : aiGatewayService.getHealth(now);

      const openVirtual = virtualTrades.filter(t => t && t.status === 'OPEN' && !t.isReal).length;
      const openRealTradesList = virtualTrades.filter(hasOpenOrUnresolvedRealExposure);
      const openReal = openRealTradesList.length;
      const evidenceTrades = resolveEvidenceTrades(virtualTrades, globalSettings);
      const evidenceGate = evaluateEvidenceGate(evidenceTrades, globalSettings, now);

      const budgetExhausted = Boolean(aiHealth.dailyBudget?.enabled && aiHealth.dailyBudget.usedTotal >= aiHealth.dailyBudget.limit);
      const tradingWithoutAiActive = Boolean(aiHealth.cooldownActive || !aiHealth.serverKeyConfigured || budgetExhausted);
      let tradingWithoutAiReason: string | null = null;
      if (!aiHealth.serverKeyConfigured) tradingWithoutAiReason = 'NO_SERVER_KEY';
      else if (aiHealth.cooldownActive) tradingWithoutAiReason = aiHealth.lastError?.status === 429 ? 'QUOTA_429' : (aiHealth.lastError?.code || 'COOLDOWN_ACTIVE');
      else if (budgetExhausted) tradingWithoutAiReason = 'DAILY_BUDGET_EXHAUSTED';

      const nextResetUtc = tradingWithoutAiActive
        ? getNextGeminiQuotaResetUtc(now)
        : null;

      const realRisk = ctx.getRealRiskHealth
        ? ctx.getRealRiskHealth(openRealTradesList, now)
        : null;

      const disabledPatternsList = Array.isArray(globalSettings.disabledPatterns) ? globalSettings.disabledPatterns : [];
      const unknownDisabledPatterns = getUnknownDisabledPatterns(disabledPatternsList);

      const flags = {
        regimeUsesRealBtcCandles: !!globalSettings.regimeUsesRealBtcCandles,
        blockEntriesOnEstimatedFeatures: !!globalSettings.blockEntriesOnEstimatedFeatures,
        modelSideAwareFeatures: !!globalSettings.modelSideAwareFeatures,
        requireModelMaturity: !!globalSettings.requireModelMaturity,
        modelMinSamplesForAdjustment: Number(globalSettings.modelMinSamplesForAdjustment) || 100,
        strictLiquidityGate: !!globalSettings.strictLiquidityGate,
        slippageTierModelEnabled: !!globalSettings.slippageTierModelEnabled,
        allowBrowserAiPoller: !!globalSettings.allowBrowserAiPoller,
        realTradingEvidenceGateEnabled: globalSettings.realTradingEvidenceGateEnabled !== false,
        evidenceGateOverride: globalSettings.evidenceGateOverride === true,
        evidenceGateMinTrades: evidenceGate.minTrades,
        evidenceGateMinDays: evidenceGate.minDays,
        evidenceGateMaxDrawdownPct: evidenceGate.maxAllowedDrawdownPct,
        staleDataPauseSec: typeof globalSettings.staleDataPauseSec === 'number' ? globalSettings.staleDataPauseSec : 300,
        learningProtectedPatternsPolicy: globalSettings.learningProtectedPatternsPolicy || 'PENALIZE_ONLY',
        aggregatedLearningMode: globalSettings.aggregatedLearningMode || 'SHADOW',
        exchangeWsObserveOnly: !!globalSettings.exchangeWsObserveOnly,
        btcFreshnessFastLoopEnabled: !!globalSettings.btcFreshnessFastLoopEnabled,
        aiDailyBudgetEnabled: !!globalSettings.aiDailyBudgetEnabled,
        aiDailyBudgetCalls: Number(globalSettings.aiDailyBudgetCalls) || 20,
        evidenceUsesArchive: !!globalSettings.evidenceUsesArchive,
        evidenceRequiredExitLogicVersion: resolveRequiredExitLogicVersion(globalSettings),
        realRiskGuardEnabled: globalSettings.realRiskGuardEnabled !== false,
        disabledPatterns: disabledPatternsList,
        unknownDisabledPatterns
      };

      const versions = {
        featuresVersion: globalSettings.modelSideAwareFeatures ? 2 : 1,
        costModelVersion: getCostModel(globalSettings).version || 2,
        exitLogicVersion: EXIT_LOGIC_VERSION
      };

      res.json({
        success: true,
        timestamp: new Date(now).toISOString(),
        versions,
        runtime: getRuntimeSnapshot(),
        http: ctx.getHttpObservability ? ctx.getHttpObservability() : null,
        exchangePing: ctx.getExchangePingHealth ? ctx.getExchangePingHealth() : null,
        loops: {
          signalScanAgeSec,
          autopilotTickAgeSec,
          watchdogTickAgeSec,
          heartbeatTickAgeSec
        },
        signalScanAgeSec,
        autopilotTickAgeSec,
        watchdogTickAgeSec,
        marketData: {
          tickersAgeSec: freshness.tickerAgeSec,
          btcOhlcvAgeSec: freshness.btcOhlcvAgeSec,
          btcOhlcvAgeMax10mSec: freshness.btcOhlcvAgeMax10mSec,
          tickerTimestamp: freshness.tickerTimestamp,
          btcOhlcvTimestamp: freshness.btcOhlcvTimestamp,
          btcRegimeTimestamp: freshness.btcRegimeTimestamp,
          btcRegimeAgeSec: freshness.btcRegimeAgeSec,
          btcCandidateTimestamp: freshness.btcCandidateTimestamp,
          btcCandidateAgeSec: freshness.btcCandidateAgeSec
        },
        tickersAgeSec: freshness.tickerAgeSec,
        btcOhlcvAgeSec: freshness.btcOhlcvAgeSec,
        btcOhlcvAgeMax10mSec: freshness.btcOhlcvAgeMax10mSec,
        entryGate,
        aiGateway: {
          ...aiHealth,
          lastSuccessAgeSec: aiHealth.lastSuccessAt ? Math.max(0, Math.round((now - aiHealth.lastSuccessAt) / 1000)) : null
        },
        tradingWithoutAi: {
          active: tradingWithoutAiActive,
          reason: tradingWithoutAiReason,
          nextResetUtc
        },
        realRisk,
        openPositions: {
          virtual: openVirtual,
          real: openReal,
          total: openVirtual + openReal
        },
        evidenceGate,
        regimes: {
          current: signalsCache?.marketRegime || 'UNKNOWN',
          legacy: signalsCache?.regimeLegacy || signalsCache?.marketRegime || 'UNKNOWN',
          real: signalsCache?.regimeReal || signalsCache?.shadowRegimeReal?.regime || 'UNAVAILABLE'
        },
        allowedPatterns: [...SCANNER_PATTERN_NAMES],
        unknownDisabledPatterns,
        flags
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || String(err) });
    }
  });

  // T7.4: POST /api/system/expert-instructions/rollback
  router.post('/system/expert-instructions/rollback', async (req: Request, res: Response) => {
    try {
      const requestedId = req.body?.id;
      const dbData = ctx.getCachedDB() || {};
      const dbHistory = Array.isArray(dbData.aiExpertTraderInstructionsHistory)
        ? dbData.aiExpertTraderInstructionsHistory
        : [];
      const history = dbHistory.length > 0 ? dbHistory : loadExpertInstructionsHistory();

      if (!Array.isArray(history) || history.length === 0) {
        return res.status(404).json({ success: false, error: 'История версий инструкций пуста' });
      }

      const target = requestedId
        ? history.find((item: any) => item && item.id === requestedId)
        : history[history.length - 1];

      if (!target || typeof target.instructions !== 'string') {
        return res.status(404).json({ success: false, error: 'Версия не найдена в истории' });
      }

      const reason = `Откат к версии ${target.id} от ${new Date(target.timestamp || Date.now()).toLocaleString()}`;
      if (ctx.setExpertInstructions) {
        ctx.setExpertInstructions(target.instructions, 'USER', reason);
      } else {
        const globalSettings = ctx.getGlobalSettings();
        if (globalSettings) {
          globalSettings.aiExpertTraderInstructions = target.instructions;
        }
        await ctx.saveSettings?.();
      }

      res.json({
        success: true,
        restoredId: target.id,
        restoredTimestamp: target.timestamp,
        instructions: target.instructions,
        data: sanitizeSettingsForClient(ctx.getGlobalSettings())
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || String(err) });
    }
  });

  // N1: POST /api/system/real-risk/rearm
  router.post('/system/real-risk/rearm', (req: Request, res: Response) => {
    try {
      const confirmToken = String(req.body?.confirm || '');
      if (confirmToken !== 'REARM') {
        return res.status(400).json({
          success: false,
          error: 'Confirmation required: body.confirm must equal "REARM"'
        });
      }
      if (!ctx.rearmRealRiskGuard) {
        return res.status(501).json({
          success: false,
          error: 'RealRiskGuard rearm handler not configured'
        });
      }
      const result = ctx.rearmRealRiskGuard(confirmToken, Date.now());
      if (!result.ok) {
        return res.status(400).json({ success: false, error: result.error, realRisk: result.state });
      }
      res.json({ success: true, realRisk: result.state });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || String(err) });
    }
  });

  return router;
}
