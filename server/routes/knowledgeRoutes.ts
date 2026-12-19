import express from 'express';
import type { Request, Response, Router } from 'express';
import { Type } from '@google/genai';
import { DEFAULT_AI_MODEL } from '../config/aiModels.ts';
import { isKnowledgeRuleActive } from '../../src/lib/knowledgeRuleLifecycle.ts';
import { getVirtualRuleLearningStatus } from '../services/virtualRuleLearningService.ts';
import { getAllAgentRuleLearningStatus } from '../services/agentRuleLearningService.ts';
import { getAllAgentObservationLearningStatus } from '../services/agentObservationLearningService.ts';
import {
  activateAgentRuleCandidate,
  applyKnowledgeGovernanceProposal,
  getKnowledgeGovernanceStatus,
  rejectKnowledgeGovernanceProposal,
  rollbackAgentRuleActivation,
  rollbackKnowledgeGovernanceProposal
} from '../services/knowledgeGovernanceService.ts';
import {
  findAgentGovernanceCandidate,
  getAgentGovernanceSnapshot
} from '../services/agentGovernanceService.ts';
import { isCanonicalAgentId } from '../services/agentRegistry.ts';

export interface KnowledgeRouterContext {
  getKnowledgeBase: () => any[];
  setKnowledgeBase: (kb: any[]) => void;
  saveKnowledgeDB: (rule: any) => Promise<void>;
  deleteKnowledgeDB: (id: string) => Promise<void>;
  getModelWeights: () => any;
  getModelStatus: () => any;
  runAiGeneration: (params: any) => Promise<any>;
  getArchivistPrompt: (rules: string, minSim: number, maxClusters: number) => string;
  getRuleTesterPrompt: (rule: string, symbol: string, side: string, entryPrice: number) => string;
  safeJsonParse: (json: string, fallback: any) => any;
  getJaccardSimilarity: (str1: string, str2: string) => number;
  runSmartArchivistCycle: (manual: boolean) => Promise<any>;
  runNewAIPerformanceOptimizationCircuit: (manual: boolean) => Promise<any>;
  runAutonomousKnowledgeRebalance?: () => Promise<any>;
  getGlobalSettings?: () => any;
  persistKnowledgeBase?: (rules: any[]) => Promise<void>;
  governanceFilePath?: string;
  getAgentExchangeLogs: () => any[];
  getCachedDB: () => any;
  requestDBSave: () => void;
  flushDB: () => void;
  syncToFirebase?: (db: any) => Promise<void>;
  getDb: () => any;
  isFirebaseFirestoreDisabled: boolean;
  OWNER_ID: string;
  streamEmitter: { emit: (event: string, ...args: any[]) => boolean };
  getVirtualTrades: () => any[];
  getCommitteeVetoShadowStats: () => any;
  getMarketRegime: () => string;
  log400: (route: string, msg: string) => void;
}

export function createKnowledgeRouter(ctx: KnowledgeRouterContext): Router {
  const router = express.Router();

  // GET /api/knowledge
  router.get('/knowledge', (req: Request, res: Response) => {
    const kb = ctx.getKnowledgeBase();
    const learningInfo = {
      method: "SAR Peak Reversal & Volume Decay Analysis",
      base: "Historical comparison of successful bidirectional quantum scalps (SHORT & LONG on WEEX)",
      active_rules: kb.filter(isKnowledgeRuleActive).length,
      status: "Online",
      last_update: Date.now()
    };
    res.json({
      success: true,
      data: kb,
      learning: learningInfo,
      signal_route: "Market Data -> CCXT/WS -> Patterns (SAR/VWAP/Shadow) -> Signal Engine -> SSE/Telegram",
      model: {
        weights: ctx.getModelWeights(),
        status: ctx.getModelStatus()
      }
    });
  });

  // GET /api/virtual-rule-learning/status — read-only PAPER evidence journal.
  router.get('/virtual-rule-learning/status', (_req: Request, res: Response) => {
    try {
      res.json({ success: true, data: getVirtualRuleLearningStatus() });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || 'Virtual rule learning status unavailable' });
    }
  });

  // GET /api/agent-rule-learning/status — independent read-only HUNTER/BEAR shadow journals.
  router.get('/agent-rule-learning/status', (_req: Request, res: Response) => {
    try {
      res.json({ success: true, data: getAllAgentRuleLearningStatus() });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || 'Agent rule learning status unavailable' });
    }
  });

  const governanceOptions = () => ctx.governanceFilePath ? { filePath: ctx.governanceFilePath } : {};
  const governanceSnapshot = () => getAgentGovernanceSnapshot({
    knowledgeBase: ctx.getKnowledgeBase(),
    settings: ctx.getGlobalSettings?.() || {},
    governanceFilePath: ctx.governanceFilePath
  });
  const persistKnowledgeBase = async (rules: any[]) => {
    if (!ctx.persistKnowledgeBase) throw new Error('KNOWLEDGE_PERSISTENCE_NOT_CONFIGURED');
    await ctx.persistKnowledgeBase(rules);
  };
  const governanceError = (res: Response, error: any) => {
    const code = String(error?.message || 'GOVERNANCE_OPERATION_FAILED');
    const status = code === 'KNOWLEDGE_PERSISTENCE_NOT_CONFIGURED' ? 503
      : code.includes('NOT_FOUND') ? 404
      : code.includes('CONFLICT') || code.includes('ALREADY_ACTIVE') ? 409
      : 400;
    return res.status(status).json({ success: false, error: code });
  };
  const manualInput = (req: Request) => ({
    confirmed: req.body?.confirmed === true,
    actor: typeof req.body?.actor === 'string' ? req.body.actor.trim().slice(0, 100) : '',
    persistKnowledgeBase
  });

  // Canonical registry, exact RuleSet bindings, evidence and durable lifecycle observations.
  router.get('/agent-governance/status', (_req: Request, res: Response) => {
    try {
      res.json({ success: true, data: governanceSnapshot() });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || 'Agent governance status unavailable' });
    }
  });

  router.get('/agent-governance/agents/:agentId', (req: Request, res: Response) => {
    try {
      if (!isCanonicalAgentId(req.params.agentId)) {
        return res.status(400).json({ success: false, error: 'UNKNOWN_CANONICAL_AGENT' });
      }
      const snapshot = governanceSnapshot();
      const agent = snapshot.agents.find(item => item.id === req.params.agentId);
      const detailedLearning = getAllAgentRuleLearningStatus().agents[req.params.agentId]
        || getAllAgentObservationLearningStatus().agents[req.params.agentId]
        || null;
      res.json({ success: true, data: { ...agent, detailedLearning, cohort: snapshot.cohort } });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || 'Agent governance details unavailable' });
    }
  });

  router.get('/agent-governance/proposals', (_req: Request, res: Response) => {
    try {
      res.json({ success: true, data: getKnowledgeGovernanceStatus(ctx.governanceFilePath) });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || 'Governance proposals unavailable' });
    }
  });

  router.post('/agent-governance/proposals/:proposalId/apply', async (req: Request, res: Response) => {
    try {
      const result = await applyKnowledgeGovernanceProposal(
        req.params.proposalId,
        ctx.getKnowledgeBase(),
        manualInput(req),
        governanceOptions()
      );
      ctx.streamEmitter.emit('signals_updated');
      res.json({ success: true, data: result });
    } catch (error: any) { governanceError(res, error); }
  });

  router.post('/agent-governance/proposals/:proposalId/reject', async (req: Request, res: Response) => {
    try {
      const proposal = await rejectKnowledgeGovernanceProposal(req.params.proposalId, {
        confirmed: req.body?.confirmed === true,
        actor: typeof req.body?.actor === 'string' ? req.body.actor : '',
        reason: typeof req.body?.reason === 'string' ? req.body.reason : ''
      }, governanceOptions());
      ctx.streamEmitter.emit('signals_updated');
      res.json({ success: true, data: proposal });
    } catch (error: any) { governanceError(res, error); }
  });

  router.post('/agent-governance/proposals/:proposalId/rollback', async (req: Request, res: Response) => {
    try {
      const result = await rollbackKnowledgeGovernanceProposal(
        req.params.proposalId,
        ctx.getKnowledgeBase(),
        manualInput(req),
        governanceOptions()
      );
      ctx.streamEmitter.emit('signals_updated');
      res.json({ success: true, data: result });
    } catch (error: any) { governanceError(res, error); }
  });

  router.post('/agent-governance/agents/:agentId/candidates/:ruleId/activate', async (req: Request, res: Response) => {
    try {
      if (!isCanonicalAgentId(req.params.agentId)) {
        return res.status(400).json({ success: false, error: 'UNKNOWN_CANONICAL_AGENT' });
      }
      const candidate = findAgentGovernanceCandidate(req.params.agentId, req.params.ruleId);
      if (!candidate) return res.status(404).json({ success: false, error: 'CURRENT_CANDIDATE_NOT_FOUND' });
      const result = await activateAgentRuleCandidate(
        candidate,
        req.params.agentId,
        ctx.getKnowledgeBase(),
        manualInput(req),
        governanceOptions()
      );
      ctx.streamEmitter.emit('signals_updated');
      res.json({ success: true, data: result });
    } catch (error: any) { governanceError(res, error); }
  });

  router.post('/agent-governance/activations/:activationId/rollback', async (req: Request, res: Response) => {
    try {
      const result = await rollbackAgentRuleActivation(
        req.params.activationId,
        ctx.getKnowledgeBase(),
        manualInput(req),
        governanceOptions()
      );
      ctx.streamEmitter.emit('signals_updated');
      res.json({ success: true, data: result });
    } catch (error: any) { governanceError(res, error); }
  });

  // POST /api/knowledge
  router.post('/knowledge', (req: Request, res: Response) => {
    const { rule, agent, image, filterIndicator, filterCondition, filterValue, filterAction, impact, successRate, usageCount } = req.body;
    if (rule && typeof rule === 'string') {
      const newRule: any = {
        id: `rule-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`,
        agent: agent || 'GENERAL',
        text: rule,
        image: image || undefined,
        filterIndicator: filterIndicator || undefined,
        filterCondition: filterCondition || undefined,
        filterValue: typeof filterValue === 'number' ? filterValue : undefined,
        filterAction: filterAction || undefined,
        impact: typeof impact === 'number' ? impact : undefined,
        successRate: typeof successRate === 'number' ? successRate : undefined,
        usageCount: typeof usageCount === 'number' ? usageCount : undefined,
        lifecycle: 'ACTIVE',
        source: 'MANUAL_USER',
        activation: 'USER_DIRECT',
        affectsTradingDecisions: true,
        createdAt: Date.now()
      };
      const kb = ctx.getKnowledgeBase();
      kb.push(newRule);
      ctx.saveKnowledgeDB(newRule);
      res.json({ success: true, data: kb });
    } else {
      ctx.log400('/api/knowledge', `Invalid rule format: ${typeof rule}`);
      res.status(400).json({ success: false, error: 'Invalid rule' });
    }
  });

  // DELETE /api/knowledge/:id
  router.delete('/knowledge/:id', (req: Request, res: Response) => {
    const id = req.params.id;
    const kb = ctx.getKnowledgeBase();
    const idx = kb.findIndex(r => r.id === id);
    if (idx >= 0) {
      kb.splice(idx, 1);
      ctx.deleteKnowledgeDB(id);
      res.json({ success: true, data: kb });
    } else {
      res.status(404).json({ success: false, error: 'Rule not found' });
    }
  });

  // POST /api/knowledge/rebalance
  router.post('/knowledge/rebalance', async (req: Request, res: Response) => {
    try {
      if (ctx.runAutonomousKnowledgeRebalance) {
        const result = await ctx.runAutonomousKnowledgeRebalance();
        return res.json({
          success: result?.success !== false,
          data: ctx.getKnowledgeBase(),
          proposalOnly: true,
          knowledgeBaseUnchanged: true,
          proposalCount: result?.proposalCount || 0,
          msg: 'Архивариус подготовил shadow-предложения. Активная база не изменена; активация выполняется вручную после проверки доказательств.'
        });
      }
      return res.status(503).json({
        success: false,
        error: 'KNOWLEDGE_REBALANCE_WORKER_UNAVAILABLE',
        msg: 'Архивариус временно недоступен. Активная база не изменена; legacy-замена базы отключена.'
      });
    } catch (e: any) {
      const isQuota = e?.message?.includes("429") || e?.message?.includes("quota") || e?.message?.includes("Too Many");
      if (!isQuota) {
        console.warn("AI Rebalance Error:", e?.message || e);
      }
      res.status(500).json({ success: false, error: e.message });
    }
  });

  // POST /api/knowledge/archive/:id
  router.post('/knowledge/archive/:id', async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { reason } = req.body;
      const kb = ctx.getKnowledgeBase();
      const rule = kb.find(r => r.id === id);
      if (rule) {
        rule.isArchived = true;
        rule.archivedAt = new Date().toISOString();
        rule.archiveReason = reason || 'Ручная архивация пользователем';
        rule.marketRegimeAtArchive = ctx.getMarketRegime();
        await ctx.saveKnowledgeDB(rule);
        res.json({ success: true, data: kb });
      } else {
        res.status(404).json({ success: false, error: 'Rule not found' });
      }
    } catch (e: any) {
      res.status(500).json({ success: false, error: e.message });
    }
  });

  // POST /api/knowledge/unarchive/:id
  router.post('/knowledge/unarchive/:id', async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const kb = ctx.getKnowledgeBase();
      const rule = kb.find(r => r.id === id);
      if (rule) {
        rule.isArchived = false;
        delete rule.archivedAt;
        delete rule.archiveReason;
        delete rule.marketRegimeAtArchive;
        await ctx.saveKnowledgeDB(rule);
        res.json({ success: true, data: kb });
      } else {
        res.status(404).json({ success: false, error: 'Rule not found' });
      }
    } catch (e: any) {
      res.status(500).json({ success: false, error: e.message });
    }
  });

  // POST /api/knowledge/unarchive-all
  router.post('/knowledge/unarchive-all', async (req: Request, res: Response) => {
    try {
      let unarchivedCount = 0;
      const dbData = ctx.getCachedDB();
      const kb = ctx.getKnowledgeBase();
      for (const rule of kb) {
        if (rule.isArchived) {
          rule.isArchived = false;
          delete rule.archivedAt;
          delete rule.archiveReason;
          delete rule.marketRegimeAtArchive;

          const existingIndex = dbData.knowledge ? dbData.knowledge.findIndex((r: any) => r.id === rule.id) : -1;
          if (existingIndex !== -1 && dbData.knowledge) {
            dbData.knowledge[existingIndex] = { ...rule, userId: ctx.OWNER_ID };
          }
          unarchivedCount++;
        }
      }
      ctx.requestDBSave();
      res.json({ success: true, unarchivedCount, data: kb });
    } catch (e: any) {
      res.status(500).json({ success: false, error: e.message });
    }
  });

  // POST /api/knowledge/smart-audit
  router.post('/knowledge/smart-audit', async (req: Request, res: Response) => {
    try {
      const result = await ctx.runSmartArchivistCycle(true);
      res.json({ success: true, ...result, data: ctx.getKnowledgeBase() });
    } catch (e: any) {
      res.status(500).json({ success: false, error: e.message });
    }
  });

  // POST /api/knowledge/backtest
  router.post('/knowledge/backtest', async (req: Request, res: Response) => {
    const { rule } = req.body;
    if (!rule) return res.status(400).json({ success: false, error: 'Rule is required' });

    try {
      const virtualTrades = ctx.getVirtualTrades();
      const closedTrades = virtualTrades
        .filter(t => t.status === 'CLOSED')
        .sort((a, b) => (b.closeTime || 0) - (a.closeTime || 0));
      const closedTradesWithNet = closedTrades
        .filter(t => typeof t.pnl === 'number' && Number.isFinite(t.pnl));
      const recentTrades = closedTradesWithNet.slice(0, 5);
      const excludedMissingNet = closedTrades.length - closedTradesWithNet.length;

      if (recentTrades.length === 0) {
        return res.json({
          success: true,
          message: 'Нет закрытых PAPER-сделок с записанным finite NET для исследовательского теста. Сделки без NET не считаются нулевыми.'
        });
      }

      let avoidedLosses = 0;
      let missedProfits = 0;
      let analysisMsg = '';

      for (const trade of recentTrades) {
        const isProfitable = trade.pnl > 0;
        const prompt = ctx.getRuleTesterPrompt(rule, trade.symbol, trade.side, trade.entryPrice);

        try {
          const response = await ctx.runAiGeneration({
            priority: 1,
            model: DEFAULT_AI_MODEL,
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            config: {
              responseMimeType: "application/json",
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  wouldBlock: { type: Type.BOOLEAN },
                  reason: { type: Type.STRING }
                },
                required: ["wouldBlock", "reason"]
              }
            }
          });
          if ((response as any)?.isFallback) {
            analysisMsg += `[${trade.symbol}]: Пропущено (ИИ недоступен)\n`;
            continue;
          }
          const ans = ctx.safeJsonParse(response.text, {});
          if (typeof ans.wouldBlock !== 'boolean') {
            analysisMsg += `[${trade.symbol}]: Пропущено (некорректный ответ ИИ)\n`;
            continue;
          }
          if (ans.wouldBlock) {
            if (isProfitable) missedProfits++;
            else avoidedLosses++;
            analysisMsg += `[${trade.symbol}]: Блокировка - ${ans.reason}\n`;
          } else {
            analysisMsg += `[${trade.symbol}]: Пропущено\n`;
          }
        } catch {}
        await new Promise(r => setTimeout(r, 300));
      }

      const report = `Исследовательский AI-backtest ${recentTrades.length} последних PAPER-сделок с записанным NET (не strict OOS и не доказательство прибыльности).\nИсключено без корректного NET: ${excludedMissingNet}.\nУбытков предотвращено в модели: ${avoidedLosses}\nПрибылей упущено в модели: ${missedProfits}\n\nЛог:\n${analysisMsg}`;
      res.json({
        success: true,
        report,
        methodology: 'EXPLORATORY_LATEST_FIVE_PAPER_AI_REVIEW',
        evaluatedCount: recentTrades.length,
        excludedMissingNet
      });
    } catch (e: any) {
      res.status(500).json({ success: false, error: e.message });
    }
  });

  // GET /api/agent-exchange/logs
  router.get('/agent-exchange/logs', (req: Request, res: Response) => {
    res.json({ success: true, data: ctx.getAgentExchangeLogs() });
  });

  // GET /api/agent-exchange/reports
  router.get('/agent-exchange/reports', (req: Request, res: Response) => {
    const dbData = ctx.getCachedDB();
    res.json({ success: true, data: dbData.aiPerformanceReports || [] });
  });

  // GET /api/committee-veto-shadow-stats
  router.get('/committee-veto-shadow-stats', (req: Request, res: Response) => {
    res.json({ success: true, data: ctx.getCommitteeVetoShadowStats() });
  });

  // GET /api/ai-committee/stats
  router.get('/ai-committee/stats', (req: Request, res: Response) => {
    try {
      const dbData = ctx.getCachedDB();
      const history = dbData.aiCommitteeHistory || [];
      const now = Date.now();
      const last24h = history.filter((h: any) => now - h.timestamp <= 24 * 3600 * 1000);

      const stats = {
        totalRuns: last24h.length,
        bull: { LONG: 0, SHORT: 0, NEUTRAL: 0 } as Record<string, number>,
        bear: { LONG: 0, SHORT: 0, NEUTRAL: 0 } as Record<string, number>,
        judge: { LONG: 0, SHORT: 0, NEUTRAL: 0 } as Record<string, number>
      };

      last24h.forEach((h: any) => {
        const bullDec = (h.bullDecision || 'NEUTRAL').toUpperCase();
        const bearDec = (h.bearDecision || 'NEUTRAL').toUpperCase();
        const judgeDec = (h.judgeDecision || 'NEUTRAL').toUpperCase();

        if (stats.bull[bullDec] !== undefined) stats.bull[bullDec]++;
        else stats.bull.NEUTRAL++;

        if (stats.bear[bearDec] !== undefined) stats.bear[bearDec]++;
        else stats.bear.NEUTRAL++;

        if (stats.judge[judgeDec] !== undefined) stats.judge[judgeDec]++;
        else stats.judge.NEUTRAL++;
      });

      const hourlyHist = [];
      for (let i = 23; i >= 0; i--) {
        const startMs = now - (i + 1) * 3600 * 1000;
        const endMs = now - i * 3600 * 1000;

        const date = new Date(endMs);
        const label = date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });

        const inHour = last24h.filter((h: any) => h.timestamp > startMs && h.timestamp <= endMs);
        const hStats: Record<string, number> = { LONG: 0, SHORT: 0, NEUTRAL: 0 };

        inHour.forEach((h: any) => {
          const jd = (h.judgeDecision || 'NEUTRAL').toUpperCase();
          if (hStats[jd] !== undefined) hStats[jd]++;
          else hStats.NEUTRAL++;
        });

        hourlyHist.push({
          time: label,
          LONG: hStats.LONG,
          SHORT: hStats.SHORT,
          NEUTRAL: hStats.NEUTRAL
        });
      }

      res.json({
        success: true,
        data: {
          stats,
          hourlyHist,
          recent: last24h.slice(-30).reverse()
        }
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // POST /api/agent-exchange/optimize
  router.post('/agent-exchange/optimize', async (req: Request, res: Response) => {
    try {
      const result = await ctx.runNewAIPerformanceOptimizationCircuit(true);
      res.json({ success: true, ...result, logs: ctx.getAgentExchangeLogs() });
    } catch (e: any) {
      res.status(500).json({ success: false, error: e.message });
    }
  });

  // POST /api/agent-exchange/clear
  router.post('/agent-exchange/clear', (req: Request, res: Response) => {
    const logs = ctx.getAgentExchangeLogs();
    logs.length = 0;
    const systemTimeNow = Date.now();
    logs.push({
      id: `seed_${Date.now()}`,
      timestamp: systemTimeNow,
      fromAgent: 'RETROSPECTIVE',
      toAgent: 'ALL',
      message: 'Логи обмена данными очищены',
      details: 'Очистка буфера выполнена пользователем. Начинается запись нового цикла совещаний.',
      type: 'info'
    });

    const dbData = ctx.getCachedDB();
    dbData.agentExchangeLogs = logs;
    ctx.flushDB();
    if (ctx.getDb() && !ctx.isFirebaseFirestoreDisabled && ctx.syncToFirebase) {
      ctx.syncToFirebase(dbData).catch(() => {});
    }

    ctx.streamEmitter.emit('signals_updated');
    res.json({ success: true, data: logs });
  });

  return router;
}
