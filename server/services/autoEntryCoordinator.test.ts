import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import ccxt from 'ccxt';
import { AtomicStateStore } from '../atomicDbSaver.ts';
import { runProductionAutoEntryCoordinator } from './autoEntryCoordinator.ts';
import { type StrategyMarketInput } from './strategyEngine.ts';
import { executeRealOpenOnExchange, resetCcxtClientPool } from './realTradeEngine.ts';
import { type AutoEntryExecutionPort } from './autoEntryService.ts';
import {
  AgentForwardEvaluationService,
  isValidForwardEvaluationSeed,
  resolveForwardVariantApproval
} from './agentForwardEvaluationService.ts';
import { buildAgentContributionReport } from './agentContributionAnalytics.ts';

describe('P0-1b Coordinator & Multi-Account Durable Lineage', () => {
  let tmpDir: string;
  let dbPath: string;
  let store: AtomicStateStore;

  const baseMarketInput: StrategyMarketInput = {
    symbol: 'BTC/USDT',
    marketType: 'FUTURES',
    tradingMode: 'FUTURES',
    price: 65000,
    high: 65500,
    low: 64800,
    open: 64900,
    vwap: 65000,
    sar: 65300,
    rsi: 74,
    change24h: 8.5,
    volume24h: 10000000,
    avgVolume: 2000000,
    bidSpreadPct: 0.0003,
    fundingRate: 0.0001,
    allowedDirections: 'BOTH'
  };

  const makeApprovedEnvelopes = (corrId: string) => ({
    hunterDecision: {
      decisionId: `hunter_${corrId}`,
      agentName: 'HUNTER' as const,
      strategyId: 'CANONICAL_QUANT_SCALP_V2',
      strategyVersion: '2.1.0',
      action: 'APPROVE' as const,
      confidence: 88,
      approved: true,
      decisionSource: 'AI' as const,
      rationale: 'Approved SHORT setup',
      createdAt: Date.now(),
      correlationId: corrId
    },
    bearDecision: {
      decisionId: `bear_${corrId}`,
      agentName: 'BEAR' as const,
      strategyId: 'CANONICAL_QUANT_SCALP_V2',
      strategyVersion: '2.1.0',
      action: 'APPROVE' as const,
      confidence: 85,
      approved: true,
      decisionSource: 'AI' as const,
      rationale: 'Risk verified',
      createdAt: Date.now(),
      correlationId: corrId
    }
  });

  const makeCustomPort = (
    execFn: AutoEntryExecutionPort['executeRealOpenOnExchange']
  ): AutoEntryExecutionPort => ({
    executeRealOpenOnExchange: execFn,
    setRealTradeSlTpOnExchange: vi.fn().mockResolvedValue(true),
    saveTradeDB: vi.fn().mockResolvedValue(undefined),
    saveBalanceDB: vi.fn().mockResolvedValue(undefined),
    logStructured: vi.fn()
  });

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p01b-coord-'));
    dbPath = path.join(tmpDir, 'database.json');
    fs.writeFileSync(dbPath, JSON.stringify({ trades: [], decisionBundles: [], virtualBalance: 1000 }, null, 2));
    store = new AtomicStateStore(dbPath);
    resetCcxtClientPool();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('1. Confirmed OPEN keeps matching orderId, status, entryPrice, side and needsReconciliation=false across returned & durable bundles', async () => {
    const corrId = 'corr_coord_open_1';
    const envelopes = makeApprovedEnvelopes(corrId);

    const res = await runProductionAutoEntryCoordinator(
      {
        symbol: 'BTC/USDT',
        isReal: true,
        marketInput: baseMarketInput,
        calculatedAmount: 100,
        leverage: 5,
        stopLoss: 66000,
        takeProfit: 62000,
        customCorrelationContext: { correlationId: corrId }
      },
      {
        store,
        ...envelopes,
        executionPort: makeCustomPort(vi.fn().mockResolvedValue({
          success: true,
          orderId: 'weex-open-901',
          entryPrice: 64950.5,
          needsReconciliation: false
        }))
      }
    );

    expect(res.executed).toBe(true);
    expect(res.status).toBe('OPEN');
    expect(res.trade.exchangeOrderId).toBe('weex-open-901');
    expect(res.trade.committeeDecisionId).toBe(res.decisionBundle.committeeEnvelope?.decisionId);
    expect(res.trade.agentDecisionIds).toEqual(expect.arrayContaining([
      res.decisionBundle.hunterEnvelope?.decisionId,
      res.decisionBundle.bearEnvelope?.decisionId,
      res.decisionBundle.committeeEnvelope?.decisionId
    ]));

    const expectedTradeResult = {
      tradeId: res.trade.id,
      status: 'OPEN',
      entryPrice: 64950.5,
      side: 'SHORT',
      orderId: 'weex-open-901',
      needsReconciliation: false
    };

    expect(res.decisionBundle.tradeResult).toMatchObject(expectedTradeResult);
    expect(res.decisionBundle.reconciliationMetadata).toMatchObject({
      needsReconciliation: false,
      orderId: 'weex-open-901'
    });

    const diskState = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
    const durableBundle = diskState.decisionBundles.find((b: any) => b.correlationId === corrId);
    const durableTrade = diskState.trades.find((t: any) => t.id === res.trade.id);
    expect(durableTrade.exchangeOrderId).toBe('weex-open-901');
    expect(durableTrade.committeeDecisionId).toBe(durableBundle.committeeEnvelope.decisionId);
    expect(durableBundle.tradeResult).toMatchObject(expectedTradeResult);
    expect(durableBundle.reconciliationMetadata).toMatchObject({
      needsReconciliation: false,
      orderId: 'weex-open-901'
    });
  });

  it('2. OPEN_UNKNOWN (both explicit ORDER_OUTCOME_UNKNOWN and unmarked failure) preserves orderId, reason, and needsReconciliation=true in returned & durable bundles', async () => {
    const corrId = 'corr_coord_unk_1';
    const envelopes = makeApprovedEnvelopes(corrId);

    const res = await runProductionAutoEntryCoordinator(
      {
        symbol: 'BTC/USDT',
        isReal: true,
        marketInput: baseMarketInput,
        calculatedAmount: 100,
        leverage: 5,
        customCorrelationContext: { correlationId: corrId }
      },
      {
        store,
        ...envelopes,
        executionPort: makeCustomPort(vi.fn().mockResolvedValue({
          success: false,
          orderId: 'weex-unk-777',
          error: 'ETIMEDOUT: socket hang up after submit'
        }))
      }
    );

    expect(res.executed).toBe(false);
    expect(res.status).toBe('OPEN_UNKNOWN');
    expect(res.trade.exchangeOrderId).toBe('weex-unk-777');
    expect(res.trade.needsReconciliation).toBe(true);

    const expectedTradeResult = {
      tradeId: res.trade.id,
      status: 'OPEN_UNKNOWN',
      side: 'SHORT',
      orderId: 'weex-unk-777',
      needsReconciliation: true,
      reason: 'ETIMEDOUT: socket hang up after submit'
    };

    expect(res.decisionBundle.tradeResult).toMatchObject(expectedTradeResult);
    expect(res.decisionBundle.reconciliationMetadata).toMatchObject({
      needsReconciliation: true,
      orderId: 'weex-unk-777',
      error: 'ETIMEDOUT: socket hang up after submit'
    });

    const diskState = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
    const durableBundle = diskState.decisionBundles.find((b: any) => b.correlationId === corrId);
    expect(durableBundle.tradeResult).toMatchObject(expectedTradeResult);
    expect(durableBundle.reconciliationMetadata).toMatchObject({
      needsReconciliation: true,
      orderId: 'weex-unk-777',
      error: 'ETIMEDOUT: socket hang up after submit'
    });
  });

  it('3. Proven pre-order CANCELLED preserves needsReconciliation=false, reason, and orderId (when returned) across returned & durable bundles', async () => {
    const corrId = 'corr_coord_cancel_1';
    const envelopes = makeApprovedEnvelopes(corrId);

    const res = await runProductionAutoEntryCoordinator(
      {
        symbol: 'BTC/USDT',
        isReal: true,
        marketInput: baseMarketInput,
        calculatedAmount: 100,
        leverage: 5,
        customCorrelationContext: { correlationId: corrId }
      },
      {
        store,
        ...envelopes,
        executionPort: makeCustomPort(vi.fn().mockResolvedValue({
          success: false,
          needsReconciliation: false,
          orderId: 'weex-cancel-zero-12',
          reason: 'ORDER_CANCELED',
          error: 'Exchange order weex-cancel-zero-12 not filled (ORDER_CANCELED)'
        }))
      }
    );

    expect(res.executed).toBe(false);
    expect(res.status).toBe('CANCELLED');
    expect(res.trade.exchangeOrderId).toBe('weex-cancel-zero-12');
    expect(res.trade.needsReconciliation).toBe(false);

    const expectedTradeResult = {
      tradeId: res.trade.id,
      status: 'CANCELLED',
      side: 'SHORT',
      orderId: 'weex-cancel-zero-12',
      needsReconciliation: false,
      reason: 'ORDER_CANCELED'
    };

    expect(res.decisionBundle.tradeResult).toMatchObject(expectedTradeResult);
    expect(res.decisionBundle.reconciliationMetadata).toMatchObject({
      needsReconciliation: false,
      orderId: 'weex-cancel-zero-12',
      reason: 'ORDER_CANCELED'
    });

    const diskState = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
    const durableBundle = diskState.decisionBundles.find((b: any) => b.correlationId === corrId);
    expect(durableBundle.tradeResult).toMatchObject(expectedTradeResult);
    expect(durableBundle.reconciliationMetadata).toMatchObject({
      needsReconciliation: false,
      orderId: 'weex-cancel-zero-12',
      reason: 'ORDER_CANCELED'
    });
  });

  it('4. Multi-account mixed outcome (1 confirmed + 1 unknown) stays OPEN_UNKNOWN, preserves both sanitized accountOutcomes and leaks zero credentials/clients/raw payloads', async () => {
    const originalCcxtWeex = (ccxt as any).weex;
    const mockClient: any = {
      markets: { 'BTC/USDT': { contractSize: 1, limits: { amount: { min: 0.001 } } } },
      market: vi.fn(() => ({ contractSize: 1, limits: { amount: { min: 0.001 } } })),
      has: { setMarginMode: false, setLeverage: false },
      loadMarkets: vi.fn().mockResolvedValue({}),
      fetchTicker: vi.fn().mockResolvedValue({ last: 65000 }),
      amountToPrecision: vi.fn((_s: string, a: number) => String(a)),
      createOrder: vi.fn()
        .mockResolvedValueOnce({
          id: 'ord-multi-prim-1',
          status: 'closed',
          average: 64980,
          info: { secretRawExchangePayload: 'RAW_EXCHANGE_BLOB_DO_NOT_STORE' }
        })
        .mockRejectedValueOnce(new Error('ETIMEDOUT on CopyAccount')),
      fetchOrder: vi.fn()
    };

    (ccxt as any).weex = class {
      constructor() {
        return mockClient;
      }
    };

    delete process.env.OFFLINE_MODE;
    delete process.env.TEST_MODE;

    try {
      const secretKeyPrimary = 'SUPER_SECRET_PRIMARY_KEY_999';
      const secretPassPrimary = 'SUPER_SECRET_PASSPHRASE_888';
      const apiKeyPrimary = 'API_KEY_PRIMARY_111';
      const apiKeyCopy = 'API_KEY_COPY_222';
      const secretKeyCopy = 'SUPER_SECRET_COPY_777';

      const engineDeps = {
        isRealTradingAllowed: () => true,
        getGlobalSettings: () => ({
          exchangeApiConfig: {
            name: 'PrimaryAcc',
            exchange: 'weex',
            apiKey: apiKeyPrimary,
            apiSecret: secretKeyPrimary,
            password: secretPassPrimary,
            isEnabled: true,
            multiAccounts: [
              {
                id: 'copy_acc',
                name: 'CopyAcc1',
                exchange: 'weex',
                apiKey: apiKeyCopy,
                apiSecret: secretKeyCopy,
                isEnabled: true
              }
            ]
          }
        }),
        formatFuturesSymbol: (s: string) => s,
        enrichExchangeError: (e: any) => e?.message || String(e)
      };

      const corrId = 'corr_coord_multi_mixed_1';
      const envelopes = makeApprovedEnvelopes(corrId);

      const res = await runProductionAutoEntryCoordinator(
        {
          symbol: 'BTC/USDT',
          isReal: true,
          marketInput: baseMarketInput,
          calculatedAmount: 100,
          leverage: 5,
          customCorrelationContext: { correlationId: corrId }
        },
        {
          store,
          ...envelopes,
          executionPort: makeCustomPort((sym, side, amt, lev) =>
            executeRealOpenOnExchange(sym, side, amt, lev, undefined, undefined, engineDeps)
          )
        }
      );

      expect(res.executed).toBe(false);
      expect(res.status).toBe('OPEN_UNKNOWN');
      expect(res.trade.needsReconciliation).toBe(true);
      expect(res.trade.exchangeOrderId).toBe('ord-multi-prim-1');

      expect(res.trade.accountOutcomes).toHaveLength(2);
      expect(res.decisionBundle.tradeResult.accountOutcomes).toHaveLength(2);
      expect(res.decisionBundle.reconciliationMetadata.accountOutcomes).toHaveLength(2);

      const diskRaw = fs.readFileSync(dbPath, 'utf8');
      const diskState = JSON.parse(diskRaw);
      const durableBundle = diskState.decisionBundles.find((b: any) => b.correlationId === corrId);
      const durableTrade = diskState.trades.find((t: any) => t.id === res.trade.id);

      expect(durableTrade.accountOutcomes).toHaveLength(2);
      expect(durableBundle.tradeResult.accountOutcomes).toHaveLength(2);
      expect(durableBundle.reconciliationMetadata.accountOutcomes).toHaveLength(2);

      const serializedDurable = JSON.stringify(diskState);
      expect(serializedDurable).not.toContain(apiKeyPrimary);
      expect(serializedDurable).not.toContain(secretKeyPrimary);
      expect(serializedDurable).not.toContain(secretPassPrimary);
      expect(serializedDurable).not.toContain(apiKeyCopy);
      expect(serializedDurable).not.toContain(secretKeyCopy);
      expect(serializedDurable).not.toContain('RAW_EXCHANGE_BLOB_DO_NOT_STORE');

      for (const outcome of durableBundle.tradeResult.accountOutcomes) {
        const keys = Object.keys(outcome);
        for (const forbidden of ['apiKey', 'apiSecret', 'secretKey', 'secret', 'password', 'passphrase', 'config', 'client', 'data', 'order']) {
          expect(keys).not.toContain(forbidden);
        }
      }
    } finally {
      (ccxt as any).weex = originalCcxtWeex;
    }
  });

  it('5. Conflicting agent lineage persists a rejected bundle but never calls execution or mutates trades/balance', async () => {
    const corrId = 'corr_coord_context_conflict';
    const approvedEnvelopes = makeApprovedEnvelopes(corrId);
    const envelopes = {
      hunterDecision: { ...approvedEnvelopes.hunterDecision, signalId: 'sig_hunter_context' },
      bearDecision: { ...approvedEnvelopes.bearDecision, signalId: 'sig_bear_context' }
    };
    const executeSpy = vi.fn();
    const executionPort = makeCustomPort(executeSpy);

    const res = await runProductionAutoEntryCoordinator(
      {
        symbol: 'BTC/USDT',
        isReal: true,
        marketInput: baseMarketInput,
        calculatedAmount: 100,
        leverage: 5,
        customCorrelationContext: { correlationId: corrId }
      },
      { store, ...envelopes, executionPort }
    );

    expect(res.executed).toBe(false);
    expect(res.status).toBe('REJECTED');
    expect(res.decisionBundle.committeeEnvelope?.rejectionReason).toBe('AGENT_CONTEXT_MISMATCH');
    expect(executeSpy).not.toHaveBeenCalled();
    expect(executionPort.saveTradeDB).not.toHaveBeenCalled();
    expect(executionPort.saveBalanceDB).not.toHaveBeenCalled();

    const diskState = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
    expect(diskState.trades).toHaveLength(0);
    expect(diskState.virtualBalance).toBe(1000);
    expect(diskState.decisionBundles).toHaveLength(1);
    expect(diskState.decisionBundles[0].correlationId).toBe(corrId);
  });

  it('6. Bear risk veto remains execution-blocking when committee consensus is in shadow mode', async () => {
    const corrId = 'corr_coord_shadow_veto';
    const approvedEnvelopes = makeApprovedEnvelopes(corrId);
    const envelopes = {
      hunterDecision: approvedEnvelopes.hunterDecision,
      bearDecision: {
        ...approvedEnvelopes.bearDecision,
        action: 'REJECT' as const,
        approved: false,
        rationale: 'Deterministic account risk limit exceeded'
      }
    };
    const executeSpy = vi.fn();
    const executionPort = makeCustomPort(executeSpy);

    const res = await runProductionAutoEntryCoordinator(
      {
        symbol: 'BTC/USDT',
        isReal: true,
        marketInput: baseMarketInput,
        calculatedAmount: 100,
        leverage: 5,
        customCorrelationContext: { correlationId: corrId }
      },
      {
        store,
        ...envelopes,
        executionPort,
        isCommitteeConsensusEnabled: false
      }
    );

    expect(res.executed).toBe(false);
    expect(res.status).toBe('REJECTED');
    expect(res.decisionBundle.verdict).toBe('VETO');
    expect(res.decisionBundle.committeeEnvelope?.rejectionReason).toBe('RISK_VETO');
    expect(executeSpy).not.toHaveBeenCalled();
    expect(executionPort.saveTradeDB).not.toHaveBeenCalled();
    expect(executionPort.saveBalanceDB).not.toHaveBeenCalled();

    const diskState = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
    expect(diskState.trades).toHaveLength(0);
    expect(diskState.virtualBalance).toBe(1000);
    expect(diskState.decisionBundles[0].agentEnvelopes).toHaveLength(3);
  });

  it('7. Independent runner failure is persisted as safe runtime diagnostics and blocks execution', async () => {
    const corrId = 'corr_coord_independent_failure';
    const approved = makeApprovedEnvelopes(corrId);
    const executeSpy = vi.fn();
    const executionPort = makeCustomPort(executeSpy);

    const res = await runProductionAutoEntryCoordinator(
      {
        symbol: 'BTC/USDT',
        isReal: true,
        marketInput: baseMarketInput,
        calculatedAmount: 100,
        leverage: 5,
        customCorrelationContext: { correlationId: corrId }
      },
      {
        store,
        executionPort,
        agentRunners: {
          hunter: () => ({ ...approved.hunterDecision, decisionId: 'hunter_independent_ok' }),
          bear: () => { throw new Error('RAW_PROVIDER_SECRET_MUST_NOT_PERSIST'); }
        }
      }
    );

    expect(res.executed).toBe(false);
    expect(res.status).toBe('REJECTED');
    expect(res.decisionBundle.bearEnvelope).toMatchObject({
      status: 'UNAVAILABLE',
      errorCode: 'AGENT_RUNNER_FAILED',
      approved: false
    });
    expect(res.decisionBundle.committeeEnvelope?.rejectionReason).toBe('AGENT_UNAVAILABLE');
    expect(res.decisionBundle.agentRuntime).toMatchObject({
      execution: 'ISOLATED_PARALLEL',
      agents: [
        { agentName: 'HUNTER', status: 'OK' },
        { agentName: 'BEAR', status: 'UNAVAILABLE', errorCode: 'AGENT_RUNNER_FAILED' }
      ]
    });
    expect(executeSpy).not.toHaveBeenCalled();

    const diskRaw = fs.readFileSync(dbPath, 'utf8');
    expect(diskRaw).not.toContain('RAW_PROVIDER_SECRET_MUST_NOT_PERSIST');
    const diskState = JSON.parse(diskRaw);
    expect(diskState.trades).toHaveLength(0);
    expect(diskState.decisionBundles[0].agentRuntime.execution).toBe('ISOLATED_PARALLEL');
  });

  it('8. Bear veto freezes a directional seed without execution, balance changes or credentials', async () => {
    const corrId = 'corr_coord_forward_veto';
    const approved = makeApprovedEnvelopes(corrId);
    const executeSpy = vi.fn();
    const executionPort = makeCustomPort(executeSpy);
    const res = await runProductionAutoEntryCoordinator({
      symbol: 'BTC/USDT',
      isReal: true,
      marketInput: baseMarketInput,
      calculatedAmount: 100,
      leverage: 5,
      stopLoss: 66000,
      takeProfit: 62000,
      customCorrelationContext: { correlationId: corrId }
    }, {
      store,
      hunterDecision: approved.hunterDecision,
      bearDecision: {
        ...approved.bearDecision,
        action: 'REJECT',
        approved: false,
        rationale: 'Synthetic veto'
      },
      executionPort,
      forwardEvaluationSettings: {
        maxLifetimeHours: 2,
        apiKey: 'marker-a',
        apiSecret: 'marker-b',
        passphrase: 'marker-c'
      }
    });

    const seed = res.decisionBundle.forwardEvaluationSeed!;
    expect(res.status).toBe('REJECTED');
    expect(seed).toMatchObject({
      side: 'SHORT', market: 'REAL', nonAgentGateApproved: true, evaluationHorizonHours: 2
    });
    expect(isValidForwardEvaluationSeed(seed)).toBe(true);
    expect(resolveForwardVariantApproval(seed, res.decisionBundle, 'WITHOUT_HUNTER')).toBe(false);
    expect(resolveForwardVariantApproval(seed, res.decisionBundle, 'WITHOUT_BEAR')).toBe(true);
    expect(resolveForwardVariantApproval(seed, res.decisionBundle, 'WITHOUT_AGENTS')).toBe(true);
    expect(executeSpy).not.toHaveBeenCalled();
    expect(executionPort.saveTradeDB).not.toHaveBeenCalled();
    expect(executionPort.saveBalanceDB).not.toHaveBeenCalled();

    const diskRaw = fs.readFileSync(dbPath, 'utf8');
    expect(diskRaw).not.toContain('marker-a');
    expect(diskRaw).not.toContain('marker-b');
    expect(diskRaw).not.toContain('marker-c');
    const disk = JSON.parse(diskRaw);
    expect(disk.trades).toHaveLength(0);
    expect(disk.virtualBalance).toBe(1000);
    expect(disk.decisionBundles[0].forwardEvaluationStatus).toBe('PENDING');
  });

  it('9. Approved execution preserves its trading result and carries the same frozen seed lineage', async () => {
    const corrId = 'corr_coord_forward_approved';
    const envelopes = makeApprovedEnvelopes(corrId);
    const res = await runProductionAutoEntryCoordinator({
      symbol: 'BTC/USDT',
      isReal: true,
      marketInput: baseMarketInput,
      calculatedAmount: 100,
      leverage: 5,
      customCorrelationContext: { correlationId: corrId }
    }, {
      store,
      ...envelopes,
      forwardEvaluationSettings: { maxLifetimeHours: 1 },
      executionPort: makeCustomPort(vi.fn().mockResolvedValue({
        success: true,
        orderId: 'forward-open-1',
        entryPrice: 64990,
        needsReconciliation: false
      }))
    });

    expect(res.status).toBe('OPEN');
    expect(res.executed).toBe(true);
    expect(res.decisionBundle.forwardEvaluationSeed).toMatchObject({ side: 'SHORT', market: 'REAL' });
    expect(isValidForwardEvaluationSeed(res.decisionBundle.forwardEvaluationSeed)).toBe(true);
    const disk = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
    const durable = disk.decisionBundles.find((bundle: any) => bundle.correlationId === corrId);
    expect(durable.forwardEvaluationSeed.seedFingerprint).toBe(res.decisionBundle.forwardEvaluationSeed.seedFingerprint);
    expect(durable.forwardEvaluationStatus).toBe('PENDING');
    expect(durable.finalTradeId).toBe(res.trade.id);
  });

  it('10. Scanner-consensus rejection votes once, freezes forward lineage and has zero execution side effects', async () => {
    const corrId = 'corr_coord_scanner_consensus_reject';
    const approved = makeApprovedEnvelopes(corrId);
    const hunterRunner = vi.fn(() => approved.hunterDecision);
    const bearRunner = vi.fn(() => approved.bearDecision);
    const executeSpy = vi.fn();
    const executionPort = makeCustomPort(executeSpy);

    const res = await runProductionAutoEntryCoordinator({
      symbol: 'BTC/USDT',
      isReal: false,
      marketInput: {
        ...baseMarketInput,
        isCommitteeConsensusEnabled: true
      },
      currentSig: {
        id: 'sig_scanner_consensus_reject',
        decisionTrace: {
          consensusScore: 42,
          requiredScore: 75,
          passedConsensus: false,
          factors: []
        }
      },
      calculatedAmount: 100,
      leverage: 5,
      stopLoss: 66000,
      takeProfit: 62000,
      customCorrelationContext: { correlationId: corrId }
    }, {
      store,
      executionPort,
      agentRunners: { hunter: hunterRunner, bear: bearRunner },
      forwardEvaluationSettings: { maxLifetimeHours: 2 }
    });

    expect(res.executed).toBe(false);
    expect(res.status).toBe('REJECTED');
    expect(res.decisionBundle.verdict).toBe('REJECT');
    expect(res.decisionBundle.reason).toContain('CONSENSUS_REJECTED');
    expect(hunterRunner).toHaveBeenCalledTimes(1);
    expect(bearRunner).toHaveBeenCalledTimes(1);
    expect(res.decisionBundle.agentRuntime?.execution).toBe('ISOLATED_PARALLEL');
    expect(res.decisionBundle.forwardEvaluationSeed).toMatchObject({
      side: 'SHORT',
      market: 'PAPER',
      nonAgentGateApproved: false,
      evaluationHorizonHours: 2
    });
    expect(isValidForwardEvaluationSeed(res.decisionBundle.forwardEvaluationSeed)).toBe(true);
    expect(resolveForwardVariantApproval(res.decisionBundle.forwardEvaluationSeed!, res.decisionBundle, 'WITHOUT_HUNTER')).toBe(false);
    expect(resolveForwardVariantApproval(res.decisionBundle.forwardEvaluationSeed!, res.decisionBundle, 'WITHOUT_BEAR')).toBe(false);
    expect(resolveForwardVariantApproval(res.decisionBundle.forwardEvaluationSeed!, res.decisionBundle, 'WITHOUT_AGENTS')).toBe(false);
    expect(executeSpy).not.toHaveBeenCalled();
    expect(executionPort.saveTradeDB).not.toHaveBeenCalled();
    expect(executionPort.saveBalanceDB).not.toHaveBeenCalled();

    const disk = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
    expect(disk.trades).toHaveLength(0);
    expect(disk.virtualBalance).toBe(1000);
    expect(disk.decisionBundles).toHaveLength(1);
    expect(disk.decisionBundles[0]).toMatchObject({
      correlationId: corrId,
      verdict: 'REJECT',
      forwardEvaluationStatus: 'PENDING'
    });
    expect(disk.decisionBundles[0].forwardEvaluationSeed.seedFingerprint)
      .toBe(res.decisionBundle.forwardEvaluationSeed!.seedFingerprint);
  });

  it('11. Liquidity and wick checklist rejections retain frozen forward lineage without execution', async () => {
    const scenarios = [
      {
        key: 'liquidity',
        type: 'SAR REVERSAL',
        factors: [{ name: 'LIQUIDITY_SWEEP', passed: false }],
        reason: 'LIQUIDITY_SWEEP_UNCONFIRMED'
      },
      {
        key: 'wick',
        type: 'WICK RETEST',
        factors: [
          { name: 'LIQUIDITY_SWEEP', passed: true },
          { name: 'WICK_REJECTION', passed: false }
        ],
        reason: 'WICK_REJECTION_UNCONFIRMED'
      }
    ];
    const executeSpy = vi.fn();
    const executionPort = makeCustomPort(executeSpy);

    for (const scenario of scenarios) {
      const corrId = `corr_coord_${scenario.key}_reject`;
      const approved = makeApprovedEnvelopes(corrId);
      const hunterRunner = vi.fn(() => approved.hunterDecision);
      const bearRunner = vi.fn(() => approved.bearDecision);
      const res = await runProductionAutoEntryCoordinator({
        symbol: 'BTC/USDT',
        isReal: false,
        marketInput: {
          ...baseMarketInput,
          isCommitteeConsensusEnabled: true
        },
        currentSig: {
          id: `sig_${scenario.key}_reject`,
          type: scenario.type,
          decisionTrace: {
            consensusScore: 90,
            requiredScore: 75,
            passedConsensus: true,
            factors: scenario.factors
          }
        },
        calculatedAmount: 100,
        leverage: 5,
        stopLoss: 66000,
        takeProfit: 62000,
        customCorrelationContext: { correlationId: corrId }
      }, {
        store,
        executionPort,
        agentRunners: { hunter: hunterRunner, bear: bearRunner },
        forwardEvaluationSettings: { maxLifetimeHours: 2 }
      });

      expect(res.executed).toBe(false);
      expect(res.status).toBe('REJECTED');
      expect(res.decisionBundle.reason).toContain(scenario.reason);
      expect(hunterRunner).toHaveBeenCalledTimes(1);
      expect(bearRunner).toHaveBeenCalledTimes(1);
      expect(res.decisionBundle.agentRuntime?.execution).toBe('ISOLATED_PARALLEL');
      expect(res.decisionBundle.forwardEvaluationSeed).toMatchObject({
        side: 'SHORT',
        market: 'PAPER',
        nonAgentGateApproved: false
      });
      expect(isValidForwardEvaluationSeed(res.decisionBundle.forwardEvaluationSeed)).toBe(true);
      expect(resolveForwardVariantApproval(res.decisionBundle.forwardEvaluationSeed!, res.decisionBundle, 'WITHOUT_AGENTS')).toBe(false);
    }

    expect(executeSpy).not.toHaveBeenCalled();
    expect(executionPort.saveTradeDB).not.toHaveBeenCalled();
    expect(executionPort.saveBalanceDB).not.toHaveBeenCalled();
    const disk = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
    expect(disk.trades).toHaveLength(0);
    expect(disk.virtualBalance).toBe(1000);
    expect(disk.decisionBundles).toHaveLength(2);
    expect(disk.decisionBundles.map((bundle: any) => String(bundle.reason).split(':')[0]))
      .toEqual(expect.arrayContaining(['LIQUIDITY_SWEEP_UNCONFIRMED', 'WICK_REJECTION_UNCONFIRMED']));
    expect(disk.decisionBundles.every((bundle: any) =>
      bundle.forwardEvaluationStatus === 'PENDING' && isValidForwardEvaluationSeed(bundle.forwardEvaluationSeed)
    )).toBe(true);
  });

  it('12. Post-approval PAPER balance rejection persists execution lineage without forward ablation or state mutation', async () => {
    await store.saveState((state: any) => {
      state.settings = { main: { virtualBalance: 10 } };
      return state;
    });

    const corrId = 'corr_coord_execution_balance_reject';
    const approved = makeApprovedEnvelopes(corrId);
    const hunterRunner = vi.fn(() => approved.hunterDecision);
    const bearRunner = vi.fn(() => approved.bearDecision);
    const executeSpy = vi.fn();
    const executionPort = makeCustomPort(executeSpy);

    const res = await runProductionAutoEntryCoordinator({
      symbol: 'BTC/USDT',
      isReal: false,
      marketInput: baseMarketInput,
      calculatedAmount: 100,
      leverage: 1,
      stopLoss: 66000,
      takeProfit: 62000,
      virtualBalance: 10,
      customCorrelationContext: { correlationId: corrId }
    }, {
      store,
      executionPort,
      agentRunners: { hunter: hunterRunner, bear: bearRunner },
      forwardEvaluationSettings: { maxLifetimeHours: 1 }
    });

    expect(res.executed).toBe(false);
    expect(res.status).toBe('REJECTED');
    expect(res.reason).toContain('INSUFFICIENT_VIRTUAL_BALANCE');
    expect(res.decisionBundle.verdict).toBe('APPROVE');
    expect(res.decisionBundle.lifecycleStatus).toBe('REJECTED');
    expect(res.decisionBundle.executionResult).toMatchObject({
      executed: false,
      status: 'REJECTED',
      reason: res.reason
    });
    expect(res.decisionBundle.forwardEvaluationSeed).toMatchObject({ market: 'PAPER' });
    expect(isValidForwardEvaluationSeed(res.decisionBundle.forwardEvaluationSeed)).toBe(true);
    expect(res.decisionBundle.forwardEvaluationStatus).toBe('UNSUPPORTED');
    expect(res.decisionBundle.forwardEvaluationErrorCode).toBe('EXECUTION_REJECTED_BEFORE_POSITION');
    expect(res.decisionBundle.events.filter((event: any) => event.event === 'EXECUTION_RESULT: REJECTED')).toHaveLength(1);
    expect(hunterRunner).toHaveBeenCalledTimes(1);
    expect(bearRunner).toHaveBeenCalledTimes(1);
    expect(executeSpy).not.toHaveBeenCalled();
    expect(executionPort.saveTradeDB).not.toHaveBeenCalled();
    expect(executionPort.saveBalanceDB).not.toHaveBeenCalled();

    const disk = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
    expect(disk.trades).toHaveLength(0);
    expect(disk.settings.main.virtualBalance).toBe(10);
    expect(disk.decisionBundles).toHaveLength(1);
    const durable = disk.decisionBundles[0];
    expect(durable).toMatchObject({
      correlationId: corrId,
      verdict: 'APPROVE',
      lifecycleStatus: 'REJECTED',
      executionResult: {
        executed: false,
        status: 'REJECTED',
        reason: res.reason
      },
      forwardEvaluationStatus: 'UNSUPPORTED',
      forwardEvaluationErrorCode: 'EXECUTION_REJECTED_BEFORE_POSITION'
    });
    expect(durable.events.filter((event: any) => event.event === 'EXECUTION_RESULT: REJECTED')).toHaveLength(1);
    expect(durable.tradeResult).toBeUndefined();

    const fetchCandles = vi.fn();
    const forwardService = new AgentForwardEvaluationService({
      journalStore: new AtomicStateStore(path.join(tmpDir, 'forward-journal.json')),
      tradingStore: store,
      getExchange: () => ({}),
      fetchCandles
    });
    const forwardRun = await forwardService.runOnce([durable], Date.now() + 3 * 60 * 60 * 1000);
    expect(forwardRun.ingested).toBe(1);
    expect(forwardRun.evaluated).toBe(0);
    expect(forwardRun.skippedUnsupported).toBe(1);
    expect(fetchCandles).not.toHaveBeenCalled();
    expect(forwardService.getRecords()[0]).toMatchObject({
      status: 'UNSUPPORTED',
      lastErrorCode: 'EXECUTION_REJECTED_BEFORE_POSITION'
    });

    const analytics = buildAgentContributionReport([], [durable]);
    expect(analytics.coverage.forwardUnsupported).toBe(1);
    expect(analytics.coverage.rejectedDecisionBundles).toBe(0);
    expect(analytics.coverage.eligibleRejectedSamples).toBe(0);
    expect(analytics.coverage.rejectedExecutionConflicts).toBe(0);
    expect(analytics.coverage.strictForwardEligibleSamples).toBe(0);
  });

  it('13. Failed PAPER margin reservation commits rejection lineage without trade or balance writes', async () => {
    const corrId = 'corr_coord_execution_reservation_reject';
    const approved = makeApprovedEnvelopes(corrId);
    const executionPort = makeCustomPort(vi.fn());
    executionPort.reservePaperMargin = vi.fn().mockResolvedValue({
      success: false,
      error: 'PAPER_MARGIN_RESERVATION_FAILED'
    });

    const res = await runProductionAutoEntryCoordinator({
      symbol: 'BTC/USDT',
      isReal: false,
      marketInput: baseMarketInput,
      calculatedAmount: 100,
      leverage: 1,
      stopLoss: 66000,
      takeProfit: 62000,
      customCorrelationContext: { correlationId: corrId }
    }, {
      store,
      executionPort,
      agentRunners: {
        hunter: () => approved.hunterDecision,
        bear: () => approved.bearDecision
      },
      forwardEvaluationSettings: { maxLifetimeHours: 1 }
    });

    expect(res.executed).toBe(false);
    expect(res.status).toBe('REJECTED');
    expect(res.reason).toBe('PAPER_MARGIN_RESERVATION_FAILED');
    expect(res.decisionBundle.verdict).toBe('APPROVE');
    expect(res.decisionBundle.lifecycleStatus).toBe('REJECTED');
    expect(res.decisionBundle.forwardEvaluationStatus).toBe('UNSUPPORTED');
    expect(res.decisionBundle.forwardEvaluationErrorCode).toBe('EXECUTION_REJECTED_BEFORE_POSITION');
    expect(executionPort.reservePaperMargin).toHaveBeenCalledTimes(1);
    expect(executionPort.saveTradeDB).not.toHaveBeenCalled();
    expect(executionPort.saveBalanceDB).not.toHaveBeenCalled();

    const disk = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
    expect(disk.trades).toHaveLength(0);
    expect(disk.virtualBalance).toBe(1000);
    expect(disk.decisionBundles).toHaveLength(1);
    expect(disk.decisionBundles[0]).toMatchObject({
      correlationId: corrId,
      verdict: 'APPROVE',
      lifecycleStatus: 'REJECTED',
      executionResult: {
        executed: false,
        status: 'REJECTED',
        reason: 'PAPER_MARGIN_RESERVATION_FAILED'
      },
      forwardEvaluationStatus: 'UNSUPPORTED',
      forwardEvaluationErrorCode: 'EXECUTION_REJECTED_BEFORE_POSITION'
    });
    expect(disk.decisionBundles[0].tradeResult).toBeUndefined();
  });
});
