import { Type } from '@google/genai';
import {
  saveKnowledgeSnapshot,
  validateKnowledgeRebalanceSize,
  validateExpertInstructionModification
} from '../services/selfLearningGuard.ts';
import { DEFAULT_AI_MODEL } from '../config/aiModels.ts';
import { isKnowledgeRuleActive } from '../../src/lib/knowledgeRuleLifecycle.ts';
import {
  submitKnowledgeGovernanceProposal,
  type GovernanceEvidence,
  type SubmitKnowledgeProposalInput
} from '../services/knowledgeGovernanceService.ts';

export interface AiOptimizationWorkerContext {
  getCachedDB: () => any;
  flushDB: () => void;
  syncToFirebase: (db: any) => Promise<void>;
  isFirebaseFirestoreDisabled: boolean;
  getDb: () => any;
  getKnowledgeBase: () => any[];
  saveKnowledgeDB: (rule: any) => Promise<void>;
  deleteKnowledgeDB: (id: string) => Promise<void>;
  getVirtualTrades: () => any[];
  getGlobalSettings: () => any;
  setExpertInstructions: (instructions: string, source: string, reason?: string) => void;
  getMarketRegime: () => string;
  getMarketHealth: () => number;
  runAiGeneration: (params: any) => Promise<any>;
  safeJsonParse: (json: string, fallback: any) => any;
  getSmartArchivistPrompt: (...args: any[]) => string;
  getArchivistPrompt: (...args: any[]) => string;
  getRetrospectivePrompt: (...args: any[]) => string;
  logAgentExchange: (from: string, to: string, msg: string, details?: string, type?: string) => void;
  sendTelegramMessage: (msg: string) => void;
  streamEmitter: { emit: (event: string, ...args: any[]) => boolean };
  updatePatternBlacklistFromStats: (trades: any[]) => void;
  isMainThread: boolean;
  getReportsDir?: () => string;
  getLastRetrospectiveUpdateAt?: () => number;
  setLastRetrospectiveUpdateAt?: (ts: number) => void;
  getNowTs?: () => number;
  submitGovernanceProposal?: (
    input: SubmitKnowledgeProposalInput,
    knowledgeBase: any[]
  ) => Promise<{ proposal: any; deduplicated: boolean }>;
}

export function getJaccardSimilarity(str1: string, str2: string): number {
  const getTokens = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9а-яё]/gi, ' ').split(/\s+/).filter(Boolean));
  const t1 = getTokens(str1);
  const t2 = getTokens(str2);
  if (t1.size === 0 || t2.size === 0) return 0;
  let intersection = 0;
  for (const token of t1) {
    if (t2.has(token)) intersection++;
  }
  const union = t1.size + t2.size - intersection;
  return intersection / union;
}

export function createAiOptimizationWorker(ctx: AiOptimizationWorkerContext) {
  let isKnowledgeRebalanceRunning = false;
  let isSmartArchivistRunning = false;
  let isPerformanceOptimizationRunning = false;
  let lastSentRetrospectiveSummaryHash = '';

  function evidenceFromRule(rule: any): GovernanceEvidence | undefined {
    const evidence = rule?.evidence;
    if (!evidence || !Number.isFinite(evidence.sampleSize)) return undefined;
    const expectancyCI95 = evidence.expectancyCI95 || evidence.agentContributionDeltaCI95 || null;
    return {
      sampleSize: evidence.sampleSize,
      coveragePct: Number(evidence.coveragePct ?? 0),
      expectancyCI95,
      evidenceClass: evidence.isStrictIndependentOos ? 'STRICT_FORWARD_OOS' : 'OBSERVATIONAL_FORWARD_OOS',
      causalClaim: 'NOT_ESTABLISHED'
    };
  }

  async function proposeToArchivist(input: SubmitKnowledgeProposalInput) {
    const knowledgeBase = ctx.getKnowledgeBase();
    if (ctx.submitGovernanceProposal) return ctx.submitGovernanceProposal(input, knowledgeBase);
    return submitKnowledgeGovernanceProposal(input, knowledgeBase, { nowTs: ctx.getNowTs?.() });
  }

  async function autonomousKnowledgeRebalance() {
    if (isKnowledgeRebalanceRunning) {
      console.log("[AUTONOMOUS-LEARNING] Cycle skipped: autonomousKnowledgeRebalance is already running.");
      return;
    }
    isKnowledgeRebalanceRunning = true;
    try {
      const aiKnowledgeBase = ctx.getKnowledgeBase();
      const activeKnowledgeBase = aiKnowledgeBase.filter(isKnowledgeRuleActive);
      const currentRules = activeKnowledgeBase.map(r => `Agent: ${r.agent} | Impact: ${r.impact || 0} | SuccessRate: ${(r.successRate ?? 0.5).toFixed(2)} | Usage: ${r.usageCount || 0} | Rule: ${r.text}`).join('\n');
      if (activeKnowledgeBase.length === 0) {
        isKnowledgeRebalanceRunning = false;
        return;
      }
      
      console.log("[AUTONOMOUS-LEARNING] Starting periodic self-cleaning & rebalancing of the knowledge base...");
      
      const prompt = ctx.getArchivistPrompt(currentRules, 0.35, 3);

      const response = await ctx.runAiGeneration({
        priority: 3,
        model: DEFAULT_AI_MODEL,
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        config: {
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                agent: { type: Type.STRING },
                text: { type: Type.STRING },
                impact: { type: Type.NUMBER }
              },
              required: ["agent", "text", "impact"]
            }
          }
        }
      });

      if (response && !(response as any).isFallback && response.text) {
        const newRules = ctx.safeJsonParse(response.text, []);
        if (Array.isArray(newRules) && newRules.length > 0) {
          const activeRulesCopy = aiKnowledgeBase.filter(isKnowledgeRuleActive);

          saveKnowledgeSnapshot(aiKnowledgeBase, { reportsDir: ctx.getReportsDir?.() });
          const sizeCheck = validateKnowledgeRebalanceSize(newRules.length, activeRulesCopy.length);
          if (!sizeCheck.allowed) {
            console.warn(`[SELF-LEARNING GUARD] Blocked autonomousKnowledgeRebalance: ${sizeCheck.reason}`);
            return;
          }
          
          const builtNewRules: any[] = [];
          for (const r of newRules) {
            let totalWeights = 0;
            let weightedSRSum = 0;
            let totalUsage = 0;
            let matchedCount = 0;
            
            for (const old of activeRulesCopy) {
              const sim = getJaccardSimilarity(r.text, old.text);
              if (sim > 0.35) {
                const uc = old.usageCount || 0;
                const sr = old.successRate ?? 0.5;
                const weight = sim * (uc + 1);
                weightedSRSum += sr * weight;
                totalWeights += weight;
                totalUsage += uc;
                matchedCount++;
              }
            }

            const inheritedSR = matchedCount > 0 ? (weightedSRSum / totalWeights) : 0.5;
            const inheritedUC = matchedCount > 0 ? totalUsage : 0;

            const newRule = {
              id: `rule-${Date.now()}-${Math.random().toString(36).substring(2, 9)}-${Math.floor(Math.random() * 1000)}`,
              agent: ['SCANNER', 'MANAGER', 'LONG_MANAGER', 'GENERAL'].includes(r.agent) ? r.agent : 'GENERAL',
              text: r.text,
              impact: Number(r.impact) || 0,
              successRate: Number(inheritedSR.toFixed(4)),
              usageCount: inheritedUC,
              ruleFamilyId: `archivist_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`,
              ruleVersion: 1,
              lifecycleStatus: 'CANDIDATE',
              status: 'SHADOW',
              activation: 'MANUAL_ONLY',
              affectsTradingDecisions: false
            };
            builtNewRules.push(newRule);
          }

          const cycleKey = `autonomous-rebalance-${ctx.getNowTs?.() ?? Date.now()}`;
          const proposalResults = await Promise.allSettled(builtNewRules.map(async candidateRule => {
            const nearest = activeRulesCopy
              .map(old => ({ old, similarity: getJaccardSimilarity(candidateRule.text, old.text || '') }))
              .sort((left, right) => right.similarity - left.similarity)[0];
            return proposeToArchivist({
              action: nearest?.similarity > 0.35 ? 'PROPOSE_SUPERSEDE' : 'KEEP',
              source: 'ARCHIVIST',
              ...(nearest?.similarity > 0.35 ? { targetRuleId: nearest.old.id } : {}),
              candidateRule,
              reason: nearest?.similarity > 0.35
                ? 'Предложена новая shadow-версия похожего правила; активная база не изменена.'
                : 'Новая гипотеза Архивариуса сохранена для наблюдения; активная база не изменена.',
              cycleKey
            });
          }));
          const proposalCount = proposalResults.filter(result => result.status === 'fulfilled').length;
          console.log(`[AUTONOMOUS-LEARNING] Proposal-only rebalance: ${proposalCount} shadow proposals; active KB unchanged (${aiKnowledgeBase.length} rules).`);
          return { success: true, proposalCount, knowledgeBaseUnchanged: true, automaticMutation: false };
        }
      }
    } catch (e: any) {
      const isQuota = e?.message?.includes("429") || e?.message?.includes("quota") || e?.message?.includes("Too Many");
      if (!isQuota) {
        console.warn("[AUTONOMOUS-LEARNING] Rebalance error:", e.message);
      }
    } finally {
      isKnowledgeRebalanceRunning = false;
    }
  }

  async function runSmartArchivistCycle(manualTrigger = false) {
    if (isSmartArchivistRunning) {
      console.log("[SMART ARCHIVIST] Cycle skipped: runSmartArchivistCycle is already running.");
      return { success: false, error: "Already running" };
    }
    isSmartArchivistRunning = true;
    let regime = 'FLAT';
    let health = 50;
    let programmaticArchivedCount = 0;
    const aiKnowledgeBase = ctx.getKnowledgeBase();
    try {
      regime = ctx.getMarketRegime() || 'FLAT';
      health = ctx.getMarketHealth() || 50;
      const now = Date.now();
      
      console.log(`[SMART ARCHIVIST] Запущена модель оптимизации базы знаний. Текущий режим: ${regime}, Здоровье рынка: ${health.toFixed(1)}%`);

      try {
        ctx.updatePatternBlacklistFromStats(ctx.getVirtualTrades() as any);
      } catch (peErr) {}

      const proposeArchive = async (rule: any, reason: string) => {
        await proposeToArchivist({
          action: 'PROPOSE_ARCHIVE',
          source: 'ARCHIVIST',
          targetRuleId: rule.id,
          reason,
          marketRegime: regime,
          cycleKey: `smart-archivist-${now}`,
          evidence: evidenceFromRule(rule)
        });
        programmaticArchivedCount++;
      };

      // Шаг А: proposal-only рекомендации по неэффективным автоматическим правилам
      const lowWinrateRules = aiKnowledgeBase.filter(r => 
        isKnowledgeRuleActive(r) && 
        (r.id.startsWith('al_') || r.id.startsWith('auto_') || r.id.startsWith('rule-') || r.id.startsWith('manual_')) &&
        r.successRate !== undefined && r.successRate < 0.5
      );
      for (const rule of lowWinrateRules) {
        await proposeArchive(rule, `Низкий исторический SuccessRate ${(rule.successRate * 100).toFixed(0)}%; требуется независимая проверка N/CI95.`);
      }

      // Шаг Б: Дедупликация правил индикаторов (auto_)
      const activeAutoRules = aiKnowledgeBase.filter(r => isKnowledgeRuleActive(r) && r.id.startsWith('auto_'));
      if (activeAutoRules.length > 0) {
        const categories: Record<string, typeof activeAutoRules> = {
          'rsi': [],
          'ob': [],
          'ema': [],
          'other': []
        };

        activeAutoRules.forEach(r => {
          if (r.id.startsWith('auto_rsi_')) categories['rsi'].push(r);
          else if (r.id.startsWith('auto_ob_')) categories['ob'].push(r);
          else if (r.id.startsWith('auto_ema_')) categories['ema'].push(r);
          else categories['other'].push(r);
        });

        for (const key of ['rsi', 'ob', 'ema', 'other']) {
          const items = categories[key];
          if (items.length > 2) {
            items.sort((a, b) => {
              const rateA = a.successRate ?? 0.5;
              const rateB = b.successRate ?? 0.5;
              if (rateB !== rateA) return rateB - rateA;
              const countA = a.usageCount ?? 0;
              const countB = b.usageCount ?? 0;
              if (countB !== countA) return countB - countA;
              return b.id.localeCompare(a.id);
            });

            const toArchive = items.slice(2);
            for (const rule of toArchive) {
              await proposeArchive(rule, `Дедупликация ${key.toUpperCase()}: кандидат на архив только после доказательной проверки.`);
            }
          }
        }
      }

      // Шаг В: Дедупликация на основе активов/пар в правилах самообучения (al_ и manual_)
      const activeLearningRules = aiKnowledgeBase.filter(r => isKnowledgeRuleActive(r) && (r.id.startsWith('al_') || r.id.startsWith('manual_')));
      if (activeLearningRules.length > 0) {
        const groupedBySymbol: Record<string, typeof activeLearningRules> = {};
        activeLearningRules.forEach(r => {
          const match = r.text.match(/\|\s*([A-Z0-9/:]+)\s*\|/);
          const symbolKey = match ? match[1].trim() : 'GENERAL_AL';
          if (!groupedBySymbol[symbolKey]) groupedBySymbol[symbolKey] = [];
          groupedBySymbol[symbolKey].push(r);
        });

        for (const symbolKey in groupedBySymbol) {
          const items = groupedBySymbol[symbolKey];
          if (items.length > 2) {
            items.sort((a, b) => {
              const rateA = a.successRate ?? 0.5;
              const rateB = b.successRate ?? 0.5;
              if (rateB !== rateA) return rateB - rateA;
              const countA = a.usageCount ?? 0;
              const countB = b.usageCount ?? 0;
              if (countB !== countA) return countB - countA;
              return b.id.localeCompare(a.id);
            });

            const toArchive = items.slice(2);
            for (const rule of toArchive) {
              await proposeArchive(rule, `Дедупликация ${symbolKey}: топовые правила предложены к сохранению, активная база не изменена.`);
            }
          }
        }
      }

      // Шаг Г: Общее квотирование
      const remainingActiveAutoRules = aiKnowledgeBase.filter(r => 
        !r.isArchived && 
        (r.id.startsWith('al_') || r.id.startsWith('auto_') || r.id.startsWith('rule-') || r.id.startsWith('manual_'))
      );
      if (remainingActiveAutoRules.length > 12) {
        remainingActiveAutoRules.sort((a, b) => {
          const scoreA = (a.successRate ?? 0.5) * (a.usageCount ?? 1);
          const scoreB = (b.successRate ?? 0.5) * (b.usageCount ?? 1);
          return scoreB - scoreA;
        });
        const surplusAutoRules = remainingActiveAutoRules.slice(12);
        for (const rule of surplusAutoRules) {
          await proposeArchive(rule, 'Квотирование: избыточное правило предложено к пересмотру; автоматическая архивация запрещена.');
        }
      }

      if (programmaticArchivedCount > 0) {
        console.log(`[SMART ARCHIVIST] Proposal-only: создано ${programmaticArchivedCount} предложений; активные правила не изменены.`);
      }

      const activeRules = aiKnowledgeBase.filter(isKnowledgeRuleActive);
      const archivedRulesCandidates = aiKnowledgeBase.filter(r => r.isArchived).slice(-15);

      if (activeRules.length === 0 && archivedRulesCandidates.length === 0) {
        return { 
          success: true, 
          msg: "База знаний пуста", 
          archivedCount: 0,
          unarchivedCount: 0,
          archiveProposalsCount: programmaticArchivedCount,
          proposalOnly: true,
          knowledgeBaseUnchanged: true,
          explanation: "В базе знаний нет правил для анализа." 
        };
      }

      const activeRulesForAI = activeRules.filter(r => 
        r.id.startsWith('al_') || r.id.startsWith('auto_') || r.id.startsWith('rule-') || r.id.startsWith('manual_') || r.id.startsWith('adv_')
      ).slice(0, 15);

      const currentActiveListForAI = activeRulesForAI.map(r => ({
        id: r.id,
        agent: r.agent,
        text: r.text,
        successRate: r.successRate ?? 0.5,
        usageCount: r.usageCount ?? 0
      }));

      const currentArchivedListForAI = archivedRulesCandidates.map(r => ({
        id: r.id,
        agent: r.agent,
        text: r.text,
        successRate: r.successRate ?? 0.5,
        usageCount: r.usageCount ?? 0,
        archiveReason: r.archiveReason || '',
        marketRegimeAtArchive: r.marketRegimeAtArchive || ''
      }));

      const activeRulesCount = activeRules.length;
      const activeRulesJson = JSON.stringify(currentActiveListForAI, null, 2);
      const archivedRulesJson = JSON.stringify(currentArchivedListForAI, null, 2);

      const prompt = ctx.getSmartArchivistPrompt(
        regime,
        health,
        activeRulesCount,
        activeRulesJson,
        archivedRulesJson
      );

      const response = await ctx.runAiGeneration({
        priority: 3,
        model: DEFAULT_AI_MODEL,
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        config: {
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              rulesToArchive: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    id: { type: Type.STRING },
                    reason: { type: Type.STRING }
                  },
                  required: ["id", "reason"]
                }
              },
              rulesToUnarchive: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    id: { type: Type.STRING },
                    reason: { type: Type.STRING }
                  },
                  required: ["id", "reason"]
                }
              },
              explanation: { type: Type.STRING }
            },
            required: ["rulesToArchive", "rulesToUnarchive", "explanation"]
          }
        }
      });

      let aiArchivedCount = 0;
      let aiUnarchivedCount = 0;
      let explanationText = "Аудит завершен успешно.";

      if (response && !(response as any).isFallback && response.text) {
        const decision = ctx.safeJsonParse(response.text, { rulesToArchive: [], rulesToUnarchive: [], explanation: "" });
        explanationText = decision.explanation || "Аудит завершен успешно.";

        if (Array.isArray(decision.rulesToArchive)) {
          for (const item of decision.rulesToArchive) {
            const rule = aiKnowledgeBase.find(r => r.id === item.id);
            if (rule && !rule.isArchived) {
              await proposeToArchivist({
                action: 'PROPOSE_ARCHIVE', source: 'ARCHIVIST', targetRuleId: rule.id,
                reason: item.reason, marketRegime: regime, cycleKey: `smart-archivist-ai-${now}`,
                evidence: evidenceFromRule(rule)
              });
              aiArchivedCount++;
            }
          }
        }

        if (Array.isArray(decision.rulesToUnarchive)) {
          for (const item of decision.rulesToUnarchive) {
            const rule = aiKnowledgeBase.find(r => r.id === item.id);
            if (rule && rule.isArchived) {
              await proposeToArchivist({
                action: 'PROPOSE_UNARCHIVE', source: 'ARCHIVIST', targetRuleId: rule.id,
                reason: `${item.reason}; при ручном применении переходит только в RETEST/SHADOW`,
                marketRegime: regime, cycleKey: `smart-archivist-ai-${now}`,
                evidence: evidenceFromRule(rule)
              });
              aiUnarchivedCount++;
            }
          }
        }
      }

      const totalArchived = programmaticArchivedCount + aiArchivedCount;
      const shouldSendTelegram = manualTrigger || totalArchived > 0 || aiUnarchivedCount > 0;
      if (shouldSendTelegram) {
        const detailsProgrammatic = programmaticArchivedCount > 0 ? `🧹 <i>Авто-клининг: ${programmaticArchivedCount} предложений ожидают ручной проверки.</i>\n` : '';
        const telegramText = `💼 <b>Умный Архивариус: Proposal-only Аудит</b>\n\n` +
          `📊 <b>Фаза рынка:</b> ${regime} (Health: ${health.toFixed(1)}%)\n` +
          `📥 <b>Предложено архивировать:</b> ${totalArchived} шт. (${aiArchivedCount} по ИИ-анализу, ${programmaticArchivedCount} авто-клининг)\n` +
          `📤 <b>Предложено на RETEST/SHADOW:</b> ${aiUnarchivedCount} шт. Активная база не изменена.\n\n` +
          detailsProgrammatic +
          `💡 <b>Анализ конъюнктуры:</b>\n${explanationText}`;
        
        try {
          if (typeof ctx.sendTelegramMessage === 'function') {
            ctx.sendTelegramMessage(telegramText);
          }
        } catch (tgErr) {}
      }

      return { 
        success: true, 
        archivedCount: 0,
        unarchivedCount: 0,
        archiveProposalsCount: totalArchived,
        retestProposalsCount: aiUnarchivedCount,
        proposalOnly: true,
        knowledgeBaseUnchanged: true,
        explanation: explanationText 
      };
    } catch (e: any) {
      console.error("[SMART ARCHIVIST] Ошибка выполнения AI цикла:", e.message || e);

      let quantArchivedCount = 0;
      let quantUnarchivedCount = 0;
      for (const rule of aiKnowledgeBase) {
        if (!rule.isArchived && (rule.usageCount || 0) >= 2 && (rule.successRate ?? 0.5) < 0.40) {
          await proposeToArchivist({
            action: 'PROPOSE_ARCHIVE', source: 'QUANT_FALLBACK', targetRuleId: rule.id,
            reason: `[QUANT FALLBACK] SuccessRate ${((rule.successRate || 0)*100).toFixed(0)}% на ${rule.usageCount} наблюдениях; это не OOS-доказательство.`,
            marketRegime: regime, cycleKey: `smart-archivist-quant-${ctx.getNowTs?.() ?? Date.now()}`,
            evidence: evidenceFromRule(rule)
          });
          quantArchivedCount++;
        }
      }

      for (const rule of aiKnowledgeBase) {
        if (rule.isArchived && (rule.successRate ?? 0.5) >= 0.50) {
          if (!rule.marketRegimeAtArchive || rule.marketRegimeAtArchive === regime) {
            await proposeToArchivist({
              action: 'PROPOSE_UNARCHIVE', source: 'QUANT_FALLBACK', targetRuleId: rule.id,
              reason: 'Кандидат только на RETEST/SHADOW; автоматическое восстановление в ACTIVE запрещено.',
              marketRegime: regime, cycleKey: `smart-archivist-quant-${ctx.getNowTs?.() ?? Date.now()}`,
              evidence: evidenceFromRule(rule)
            });
            quantUnarchivedCount++;
          }
        }
      }

      const totalArchived = programmaticArchivedCount + quantArchivedCount;
      const fallbackExplanation = `Proposal-only квант-аудит для фазы ${regime}: предложено архивировать ${totalArchived} правил и отправить на RETEST/SHADOW ${quantUnarchivedCount}. Активная база не изменена; малая выборка помечается INSUFFICIENT_DATA.`;
      console.log(`[SMART ARCHIVIST] ${fallbackExplanation}`);

      const shouldSendTelegram = manualTrigger || totalArchived > 0 || quantUnarchivedCount > 0;
      if (shouldSendTelegram) {
        const detailsProgrammatic = programmaticArchivedCount > 0 ? `🧹 <i>Авто-клининг: ${programmaticArchivedCount} предложений без изменения ACTIVE.</i>\n` : '';
        const telegramText = `💼 <b>Умный Архивариус: Proposal-only Quant Audit</b>\n\n` +
          `📊 <b>Фаза рынка:</b> ${regime} (Health: ${health.toFixed(1)}%)\n` +
          `📥 <b>Предложено архивировать:</b> ${totalArchived} шт. (${quantArchivedCount} quant, ${programmaticArchivedCount} авто-клининг)\n` +
          `📤 <b>Предложено на RETEST/SHADOW:</b> ${quantUnarchivedCount} шт. Активная база не изменена.\n\n` +
          detailsProgrammatic +
          `💡 <b>Анализ конъюнктуры:</b>\n${fallbackExplanation}`;
        
        try {
          if (typeof ctx.sendTelegramMessage === 'function') {
            ctx.sendTelegramMessage(telegramText);
          }
        } catch (tgErr) {}
      }

      return { 
        success: true, 
        archivedCount: 0,
        unarchivedCount: 0,
        archiveProposalsCount: totalArchived,
        retestProposalsCount: quantUnarchivedCount,
        proposalOnly: true,
        knowledgeBaseUnchanged: true,
        explanation: fallbackExplanation 
      };
    } finally {
      isSmartArchivistRunning = false;
    }
  }

  async function runNewAIPerformanceOptimizationCircuit(manualTrigger = false) {
    if (isPerformanceOptimizationRunning) {
      console.log("[PERFORMANCE OPTIMIZER] Cycle skipped: runNewAIPerformanceOptimizationCircuit is already running.");
      return { success: false, error: "Already running" };
    }
    isPerformanceOptimizationRunning = true;
    try {
      const dbData = ctx.getCachedDB();
      const closedTrades = (dbData.trades || []).filter((t: any) => t.status === 'CLOSED');
      
      console.log(`[PERFORMANCE OPTIMIZER] Running optimization with ${closedTrades.length} closed trades.`);
      
      if (closedTrades.length === 0) {
        if (manualTrigger) {
          ctx.logAgentExchange('RETROSPECTIVE', 'ALL', 
            'Запуск ретроспективного анализа', 
            'В системе пока отсутствуют закрытые сделки. Для проведения детального ИИ-анализа необходимо дождаться закрытия как минимум одной сделки.', 
            'warning'
          );
        }
        return { success: true, count: 0, msg: "No closed trades to analyze" };
      }
      
      const lastTradesSample = closedTrades.slice(-15).map((t: any) => ({
        id: t.id,
        symbol: t.symbol,
        side: t.side,
        pnlPercent: t.pnlPercent || 0,
        pnlUsd: t.pnl || 0,
        closeReason: t.closeReason || t.notes || 'Normal Close',
        durationMinutes: t.closeTime && t.openTime ? Math.round((t.closeTime - t.openTime) / 60000) : 0,
        leverage: t.leverage || 1
      }));
      
      const aiKnowledgeBase = ctx.getKnowledgeBase();
      const activeRules = aiKnowledgeBase.filter(isKnowledgeRuleActive).map(r => ({
        id: r.id,
        agent: r.agent,
        text: r.text,
        successRate: r.successRate ?? 0.5,
        usageCount: r.usageCount ?? 0
      }));
      
      const now = Date.now();
      const oneDayMs = 24 * 60 * 60 * 1000;
      const oneWeekMs = 7 * oneDayMs;
      const oneMonthMs = 30 * oneDayMs;

      const dayTrades = closedTrades.filter((t: any) => (t.closeTime || now) >= now - oneDayMs);
      const weekTrades = closedTrades.filter((t: any) => (t.closeTime || now) >= now - oneWeekMs);
      const monthTrades = closedTrades.filter((t: any) => (t.closeTime || now) >= now - oneMonthMs);

      const calcStats = (trades: any[]) => {
        if (trades.length === 0) return { winRate: 0, count: 0, profitCount: 0, totalPnl: 0 };
        const profits = trades.filter((t: any) => (t.pnlPercent || t.pnl || 0) > 0);
        const totalPnl = trades.reduce((sum: number, t: any) => sum + (t.pnl || 0), 0);
        return {
          winRate: (profits.length / trades.length) * 100,
          count: trades.length,
          profitCount: profits.length,
          totalPnl
        };
      };

      const statsDay = calcStats(dayTrades);
      const statsWeek = calcStats(weekTrades);
      const statsMonth = calcStats(monthTrades);

      const previousReports = (dbData.aiPerformanceReports || []).slice(-5).map((r: any) => ({
        timestamp: r.timestamp,
        winRate: r.winRateAfter ?? 0,
        optimizedLogicSummary: r.optimizedLogicSummary ?? "Н/Д",
        impactAssessment: r.impactAssessment ?? "Н/Д",
        historicalSelfReview: r.historicalSelfReview ?? "Н/Д"
      }));

      const previousReportsJson = JSON.stringify(previousReports, null, 2);
      const dayWinRateFormatted = statsDay.winRate.toFixed(1);
      const dayPnlFormatted = statsDay.totalPnl.toFixed(2);
      const weekWinRateFormatted = statsWeek.winRate.toFixed(1);
      const weekPnlFormatted = statsWeek.totalPnl.toFixed(2);
      const monthWinRateFormatted = statsMonth.winRate.toFixed(1);
      const monthPnlFormatted = statsMonth.totalPnl.toFixed(2);
      const lastTradesJson = JSON.stringify(lastTradesSample, null, 2);
      const activeRulesJson = JSON.stringify(activeRules.slice(0, 20), null, 2);

      const prompt = ctx.getRetrospectivePrompt(
        previousReportsJson,
        statsDay.count, dayWinRateFormatted, dayPnlFormatted,
        statsWeek.count, weekWinRateFormatted, weekPnlFormatted,
        statsMonth.count, monthWinRateFormatted, monthPnlFormatted,
        lastTradesJson,
        activeRules.length, activeRulesJson
      );

      let rawDecision: any = null;
      try {
        const response = await ctx.runAiGeneration({
          priority: 3,
          model: DEFAULT_AI_MODEL,
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          config: {
            responseMimeType: "application/json"
          }
        });
        if (response && response.text) {
          rawDecision = ctx.safeJsonParse(response.text, null);
        }
      } catch (aiErr: any) {
        console.warn("[PERFORMANCE OPTIMIZER] Gemini API rate limited or offline. Running Quantitative Retrospective Engine.");
      }

      const getCaseInsensitiveKey = (obj: any, targetKey: string) => {
        if (!obj) return undefined;
        const normalizedTarget = targetKey.toLowerCase().replace(/_/g, '');
        for (const key of Object.keys(obj)) {
          const normalizedKey = key.toLowerCase().replace(/_/g, '');
          if (normalizedKey === normalizedTarget) {
            return obj[key];
          }
        }
        return undefined;
      };

      if (!rawDecision || !getCaseInsensitiveKey(rawDecision, 'retrospectiveSummary')) {
        const totalSample = lastTradesSample.length;
        const winCount = lastTradesSample.filter((t: any) => (t.pnlPercent || 0) > 0).length;
        const calculatedWinRate = totalSample > 0 ? (winCount / totalSample) * 100 : statsWeek.winRate;

        const worstTrade = [...lastTradesSample].sort((a: any, b: any) => (a.pnlPercent || 0) - (b.pnlPercent || 0))[0];
        const bestTrade = [...lastTradesSample].sort((a: any, b: any) => (b.pnlPercent || 0) - (a.pnlPercent || 0))[0];
        const pttpWins = lastTradesSample.filter((t: any) => (t.closeReason || '').includes('PTTP') || (t.notes || '').includes('PTTP')).length;
        const severeLossTrade = lastTradesSample.find((t: any) => (t.pnlPercent || 0) <= -15);

        let summaryText = `Программный аудит выборки из ${totalSample} сделок: винрейт ${calculatedWinRate.toFixed(1)}%.`;
        if (bestTrade && typeof bestTrade.pnlPercent === 'number') {
          summaryText += ` Лучшая сделка: ${bestTrade.symbol} (${bestTrade.pnlPercent > 0 ? '+' : ''}${bestTrade.pnlPercent.toFixed(1)}%).`;
        }
        if (worstTrade && typeof worstTrade.pnlPercent === 'number') {
          summaryText += ` Худшая сделка: ${worstTrade.symbol} (${worstTrade.pnlPercent > 0 ? '+' : ''}${worstTrade.pnlPercent.toFixed(1)}%).`;
        }

        rawDecision = {
          retrospectiveSummary: summaryText,
          winRate: calculatedWinRate,
          agentExchangeConversations: [],
          rulesToArchive: [],
          expertModifications: "",
          isFallback: true
        };
      }

      const rulesArchivedCount = 0;
      let rulesArchiveProposalsCount = 0;
      
      const decision = {
        retrospectiveSummary: getCaseInsensitiveKey(rawDecision, 'retrospectiveSummary') || getCaseInsensitiveKey(rawDecision, 'summary') || "Анализ рынка выполнен успешно.",
        winRate: Number(getCaseInsensitiveKey(rawDecision, 'winRate') ?? getCaseInsensitiveKey(rawDecision, 'win_rate') ?? getCaseInsensitiveKey(rawDecision, 'winrate') ?? 0),
        agentExchangeConversations: getCaseInsensitiveKey(rawDecision, 'agentExchangeConversations') || getCaseInsensitiveKey(rawDecision, 'conversations') || [],
        rulesToArchive: getCaseInsensitiveKey(rawDecision, 'rulesToArchive') || getCaseInsensitiveKey(rawDecision, 'rules_to_archive') || [],
        expertModifications: getCaseInsensitiveKey(rawDecision, 'expertModifications') || getCaseInsensitiveKey(rawDecision, 'expert_modifications') || "",
        optimizedLogicSummary: getCaseInsensitiveKey(rawDecision, 'optimizedLogicSummary') || "Плановая оптимизация фильтрации входов",
        impactAssessment: getCaseInsensitiveKey(rawDecision, 'impactAssessment') || "Повышение винрейта за счет ретроспективного анализа",
        historicalSelfReview: getCaseInsensitiveKey(rawDecision, 'historicalSelfReview') || "Стабильное улучшение качественных показателей"
      };
        
      if (Array.isArray(decision.agentExchangeConversations) && decision.agentExchangeConversations.length > 0) {
        for (const conv of decision.agentExchangeConversations) {
          ctx.logAgentExchange(conv.fromAgent, conv.toAgent, conv.message, conv.details, conv.type || 'info');
        }
      } else {
        ctx.logAgentExchange('RETROSPECTIVE', 'ALL', 'Ретроспективное совещание завершено', 'Ретроспектива выполнена программно (ИИ недоступен или не вернул диалогов); агенты не привлекались', 'success');
      }
      
      if (Array.isArray(decision.rulesToArchive)) {
        for (const r of decision.rulesToArchive) {
          const rule = aiKnowledgeBase.find(kb => kb.id === r.id);
          if (rule && !rule.isArchived) {
            await proposeToArchivist({
              action: 'PROPOSE_ARCHIVE', source: 'RETROSPECTIVE', targetRuleId: rule.id,
              reason: `Ретроспективная гипотеза: ${r.reason}`,
              marketRegime: ctx.getMarketRegime() || 'FLAT',
              cycleKey: `retrospective-${ctx.getNowTs?.() ?? Date.now()}`,
              evidence: evidenceFromRule(rule)
            });
            rulesArchiveProposalsCount++;
            ctx.logAgentExchange('RETROSPECTIVE', 'ARCHIVIST',
              'Отправлено предложение на пересмотр правила',
              `Правило #${rule.id} не деактивировано. Предложение ожидает доказательств и ручной проверки: ${r.reason}`,
              'info'
            );
          }
        }
      }

      const isPlaceholderModifications = 
        !decision.expertModifications ||
        decision.expertModifications.trim().length === 0 ||
        decision.expertModifications === 'Входы в штатном режиме' ||
        decision.expertModifications.includes('Pegged/Post-Only') ||
        (rawDecision as any)?.isFallback === true;

      if (!isPlaceholderModifications) {
        const nowTs = ctx.getNowTs ? ctx.getNowTs() : Date.now();
        const validation = validateExpertInstructionModification(decision.expertModifications, {
          lastRetrospectiveUpdateAt: 0,
          nowTs
        });

        if (!validation.valid) {
          console.warn(`[SELF-LEARNING GUARD] Rejected retrospective expert hypothesis: ${validation.reason}`);
          ctx.logAgentExchange(
            'SELF_LEARNING_GUARD',
            'ARCHIVIST',
            'Опасная экспертная гипотеза отклонена до proposal-журнала',
            `Причина: ${validation.reason}`,
            'warning'
          );
        } else {
          await proposeToArchivist({
            action: 'KEEP',
            source: 'RETROSPECTIVE',
            candidateRule: {
              id: `retro_expert_${nowTs}`,
              agent: 'RETROSPECTIVE',
              category: 'strategy',
              text: decision.expertModifications.trim(),
              description: decision.expertModifications.trim(),
              lifecycleStatus: 'CANDIDATE',
              status: 'SHADOW',
              ruleFamilyId: 'retrospective_expert_hypotheses',
              ruleVersion: 1,
              activation: 'MANUAL_ONLY',
              affectsTradingDecisions: false
            },
            reason: 'Гипотеза для экспертных инструкций сохранена как SHADOW; settings и торговые решения не изменены.',
            marketRegime: ctx.getMarketRegime() || 'FLAT',
            cycleKey: `retrospective-expert-${nowTs}`
          });
          ctx.logAgentExchange('RETROSPECTIVE', 'ARCHIVIST',
            'Экспертная гипотеза передана Архивариусу',
            `Инструкции НЕ обновлены. Shadow hypothesis: ${decision.expertModifications.slice(0, 100)}...`,
            'info'
          );
        }
      }
      
      const optimizerSummary = {
        timestamp: Date.now(),
        winRate: decision.winRate,
        summary: decision.retrospectiveSummary,
        expertModifications: decision.expertModifications
      };
      
      dbData.optimizerSummary = optimizerSummary;

      const newReport = {
        id: `rep_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        timestamp: Date.now(),
        analyzedTradesCount: lastTradesSample.length,
        winRateBefore: statsWeek.winRate,
        winRateAfter: decision.winRate,
        archivedRulesCount: rulesArchivedCount,
        archiveProposalsCount: rulesArchiveProposalsCount,
        proposalOnly: true,
        expertInstructionsChanged: false,
        archivedRulesList: (decision.rulesToArchive || []).map((r: any) => ({ id: r.id, reason: r.reason })),
        optimizedLogicSummary: decision.optimizedLogicSummary,
        impactAssessment: decision.impactAssessment,
        historicalSelfReview: decision.historicalSelfReview,
        stats: {
          day: statsDay,
          week: statsWeek,
          month: statsMonth
        }
      };

      dbData.aiPerformanceReports = dbData.aiPerformanceReports || [];
      dbData.aiPerformanceReports.push(newReport);
      if (dbData.aiPerformanceReports.length > 50) {
        dbData.aiPerformanceReports.shift();
      }
      
      ctx.flushDB();
      if (ctx.getDb() && !ctx.isFirebaseFirestoreDisabled) {
        ctx.syncToFirebase(dbData).catch(() => {});
      }
      
      const hasExpertModifications = decision.expertModifications && 
                                     decision.expertModifications.trim().length > 0 && 
                                     decision.expertModifications !== 'Входы в штатном режиме';
      const hasArchivedRules = rulesArchiveProposalsCount > 0;
      const hasSevereLoss = lastTradesSample.some((t: any) => t.pnlPercent <= -30);
      
      const currentSummaryHash = `${lastTradesSample.length}_${(decision.winRate || 0).toFixed(1)}_${decision.retrospectiveSummary}_${rulesArchivedCount}_${decision.expertModifications || ''}`;
      
      let shouldSendTelegram = manualTrigger || hasExpertModifications || hasArchivedRules || hasSevereLoss;
      
      if (shouldSendTelegram && !manualTrigger && currentSummaryHash === lastSentRetrospectiveSummaryHash) {
        console.log(`[PERFORMANCE OPTIMIZER] Skipping Telegram notification: Identical report already sent to user. Prevent spam.`);
        shouldSendTelegram = false;
      }

      if (shouldSendTelegram) {
        lastSentRetrospectiveSummaryHash = currentSummaryHash;
        let telegramText = `👥 <b>ИИ-Контур: Ретроспективная Оптимизация</b>\n\n` +
          `📉 <b>Выборка закрытых сделок:</b> ${lastTradesSample.length} шт.\n` +
          `🎯 <b>Расчетный винрейт ИИ:</b> ${(decision.winRate || 0).toFixed(1)}%\n\n` +
          `📝 <b>Резюме Ретроспективы:</b>\n<i>${decision.retrospectiveSummary}</i>\n` +
          (hasSevereLoss ? `⚠️ <b>ВНИМАНИЕ: Обнаружен критический убыток. Требуется ручной пересмотр; автоматические корректировки запрещены.</b>\n` : '') + `\n` +
          `🧹 <b>Предложений на архив:</b> ${rulesArchiveProposalsCount} шт. Фактически архивировано: 0.\n` +
          `⚙️ <b>Shadow-гипотеза Эксперту (не применена):</b> ${decision.expertModifications || 'Входы в штатном режиме'}`;
          
        try {
          if (typeof ctx.sendTelegramMessage === 'function') {
            ctx.sendTelegramMessage(telegramText);
          }
        } catch (tgErr) {}
      } else {
        console.log(`[PERFORMANCE OPTIMIZER] Skipping Telegram notification: no changes found or duplicate prevented (rules archived: ${rulesArchivedCount}, expert modifications: "${decision.expertModifications || 'none'}").`);
      }
      
      ctx.streamEmitter.emit('signals_updated');
      
      return {
        success: true,
        summary: decision.retrospectiveSummary,
        winRate: decision.winRate,
        rulesArchivedCount,
        rulesArchiveProposedCount: rulesArchiveProposalsCount,
        proposalOnly: true,
        expertInstructionsChanged: false,
        conversationsCount: decision.agentExchangeConversations?.length || 0
      };
    } catch (err: any) {
      console.error("[PERFORMANCE OPTIMIZER ERROR]", err.message || err);
      return { success: false, error: err.message };
    } finally {
      isPerformanceOptimizationRunning = false;
    }
  }

  function startBackgroundSchedules() {
    if (!ctx.isMainThread) return;

    // Ребалансировка базы знаний каждые 30 минут с начальной задержкой 5 минут
    setTimeout(() => {
      autonomousKnowledgeRebalance().catch(() => {});
      setInterval(() => {
        autonomousKnowledgeRebalance().catch(() => {});
      }, 30 * 60 * 1000);
    }, 5 * 60 * 1000);

    // Аудит Умного Архивариуса каждые 30 минут с начальной задержкой 12 минут
    setTimeout(() => {
      runSmartArchivistCycle(false).catch(() => {});
      setInterval(() => {
        runSmartArchivistCycle(false).catch(() => {});
      }, 30 * 60 * 1000);
    }, 12 * 60 * 1000);

    // Ретроспективная Оптимизация каждые 15 минут с начальной задержкой 3 минуты
    setTimeout(() => {
      runNewAIPerformanceOptimizationCircuit(false).catch(() => {});
      setInterval(() => {
        runNewAIPerformanceOptimizationCircuit(false).catch(() => {});
      }, 15 * 60 * 1000);
    }, 3 * 60 * 1000);
  }

  return {
    autonomousKnowledgeRebalance,
    runSmartArchivistCycle,
    runNewAIPerformanceOptimizationCircuit,
    startBackgroundSchedules
  };
}
