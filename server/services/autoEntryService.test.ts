import { describe, it, expect, vi } from 'vitest';
import { runCanonicalAutoEntry, type AutoEntryParams, type AutoEntryExecutionPort } from './autoEntryService.ts';
import { type StrategyMarketInput } from './strategyEngine.ts';

describe('AutoEntryService - Canonical Unified Entry Pipeline', () => {
  const baseShortInput: StrategyMarketInput = {
    symbol: 'BTCUSDT',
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

  const baseLongInput: StrategyMarketInput = {
    symbol: 'SOLUSDT',
    marketType: 'SPOT',
    price: 150,
    high: 152,
    low: 148,
    open: 149,
    vwap: 149.5,
    sar: 148,
    rsi: 35,
    change24h: -4.5,
    volume24h: 5000000,
    avgVolume: 1000000,
    bidSpreadPct: 0.0003,
    fundingRate: 0.0001,
    allowedDirections: 'BOTH'
  };

  const createMockPort = (): AutoEntryExecutionPort & { savedTrades: any[]; balancesSaved: number } => {
    const savedTrades: any[] = [];
    let balancesSaved = 0;

    return {
      savedTrades,
      balancesSaved,
      executeRealOpenOnExchange: vi.fn().mockResolvedValue({ success: true, entryPrice: 65000, orderId: 'ord_123' }),
      setRealTradeSlTpOnExchange: vi.fn().mockResolvedValue(true),
      saveTradeDB: vi.fn().mockImplementation(async (trade: any) => {
        const idx = savedTrades.findIndex(t => t.id === trade.id);
        if (idx !== -1) {
          savedTrades[idx] = { ...trade };
        } else {
          savedTrades.push({ ...trade });
        }
      }),
      saveBalanceDB: vi.fn().mockImplementation(async () => {
        balancesSaved++;
      }),
      logStructured: vi.fn(),
      sendTelegramMessage: vi.fn(),
      getAtomicStoreRevision: vi.fn().mockReturnValue(42)
    };
  };

  it('approves and executes virtual SHORT trade through canonical gate', async () => {
    const port = createMockPort();
    const params: AutoEntryParams = {
      symbol: 'BTCUSDT',
      isReal: false,
      marketInput: baseShortInput,
      calculatedAmount: 50,
      leverage: 10,
      stopLoss: 66000,
      takeProfit: 62000
    };

    const result = await runCanonicalAutoEntry(params, port);

    expect(result.executed).toBe(true);
    expect(result.status).toBe('OPEN');
    expect(result.side).toBe('SHORT');
    expect(result.decision.approved).toBe(true);
    expect(result.trade).toBeDefined();
    expect(result.trade.status).toBe('OPEN');
    expect(result.trade.side).toBe('SHORT');
    expect(result.trade.dataOrigin).toBe('PAPER');
    expect(result.trade.decisionSource).toBe('COMMITTEE');
    expect(result.trade.lineageStatus).toBe('COMPLIANT');
    expect(result.trade.stateRevision).toBe(42);
    expect(port.saveTradeDB).toHaveBeenCalled();
    expect(port.saveBalanceDB).toHaveBeenCalled();
    expect(port.sendTelegramMessage).toHaveBeenCalledWith(expect.stringContaining('Opened PAPER Trade'));
    expect(port.sendTelegramMessage).toHaveBeenCalledWith(expect.stringContaining('SHORT'));
    expect(port.sendTelegramMessage).toHaveBeenCalledWith(expect.stringContaining(result.trade.id));
  });

  it('rejects entry when spread exceeds fail-closed threshold', async () => {
    const port = createMockPort();
    const params: AutoEntryParams = {
      symbol: 'BTCUSDT',
      isReal: false,
      marketInput: { ...baseShortInput, bidSpreadPct: 0.15 }, // Exceeds 0.08% max limit
      calculatedAmount: 50,
      leverage: 10
    };

    const result = await runCanonicalAutoEntry(params, port);

    expect(result.executed).toBe(false);
    expect(result.status).toBe('REJECTED');
    expect(result.decision.approved).toBe(false);
    expect(result.decision.rejectionReason).toBe('HIGH_SPREAD');
    expect(port.saveTradeDB).not.toHaveBeenCalled();
  });

  it('rejects entry when signal direction mismatches canonical decision', async () => {
    const port = createMockPort();
    const params: AutoEntryParams = {
      symbol: 'BTCUSDT',
      isReal: false,
      marketInput: baseShortInput,                       // Evaluates to SHORT
      currentSig: { id: 'sig_1', isSellSignal: false },  // Signal claims LONG
      calculatedAmount: 50,
      leverage: 10
    };

    const result = await runCanonicalAutoEntry(params, port);

    expect(result.executed).toBe(false);
    expect(result.status).toBe('REJECTED');
    expect(result.reason).toContain('DIRECTION_MISMATCH');
    expect(port.saveTradeDB).not.toHaveBeenCalled();
  });

  it('executes real trade with strict PENDING_OPEN -> OPEN lifecycle', async () => {
    const port = createMockPort();
    const params: AutoEntryParams = {
      symbol: 'BTCUSDT',
      isReal: true,
      marketInput: baseShortInput,
      calculatedAmount: 100,
      leverage: 5,
      stopLoss: 66000,
      takeProfit: 62000
    };

    const result = await runCanonicalAutoEntry(params, port);

    expect(result.executed).toBe(true);
    expect(result.status).toBe('OPEN');
    expect(result.side).toBe('SHORT');
    expect(result.trade.status).toBe('OPEN');
    expect(result.trade.side).toBe('SHORT');
    expect(result.trade.isReal).toBe(true);
    expect(result.trade.dataOrigin).toBe('LIVE');
    expect(result.trade.lineageStatus).toBe('COMPLIANT');

    // Verify durable lifecycle transitions were persisted
    expect(port.savedTrades.length).toBeGreaterThanOrEqual(1);
    const historyTypes = result.trade.history.map((h: any) => h.type);
    expect(historyTypes).toContain('PENDING_OPEN');
    expect(historyTypes).toContain('OPEN');
  });

  it('handles exchange rejection safely by marking trade CANCELLED', async () => {
    const port = createMockPort();
    port.executeRealOpenOnExchange = vi.fn().mockResolvedValue({
      success: false,
      needsReconciliation: false,
      reason: 'INSUFFICIENT_MARGIN',
      error: 'INSUFFICIENT_MARGIN'
    });

    const params: AutoEntryParams = {
      symbol: 'BTCUSDT',
      isReal: true,
      marketInput: baseShortInput,
      calculatedAmount: 100,
      leverage: 5
    };

    const result = await runCanonicalAutoEntry(params, port);

    expect(result.executed).toBe(false);
    expect(result.status).toBe('CANCELLED');
    expect(result.trade.status).toBe('CANCELLED');
    expect(result.trade.needsReconciliation).toBe(false);
    expect(result.trade.closeReason).toBe('INSUFFICIENT_MARGIN');
  });

  it('handles network failure during real execution by marking OPEN_UNKNOWN with reconciliation flag', async () => {
    const port = createMockPort();
    port.executeRealOpenOnExchange = vi.fn().mockRejectedValue(new Error('ETIMEDOUT: Connection reset by peer'));

    const params: AutoEntryParams = {
      symbol: 'BTCUSDT',
      isReal: true,
      marketInput: baseShortInput,
      calculatedAmount: 100,
      leverage: 5
    };

    const result = await runCanonicalAutoEntry(params, port);

    expect(result.executed).toBe(false);
    expect(result.status).toBe('OPEN_UNKNOWN');
    expect(result.trade.status).toBe('OPEN_UNKNOWN');
    expect(result.trade.needsReconciliation).toBe(true);
  });

  it('blocks entry when committee consensus fails or score is below 75', async () => {
    const port = createMockPort();
    const params: AutoEntryParams = {
      symbol: 'BTCUSDT',
      isReal: false,
      marketInput: baseShortInput,
      calculatedAmount: 100,
      leverage: 5,
      currentSig: {
        symbol: 'BTCUSDT',
        decisionTrace: {
          passedConsensus: false,
          consensusScore: 68,
          verdict: 'REJECT'
        }
      } as any
    };

    const result = await runCanonicalAutoEntry(params, port);
    expect(result.executed).toBe(false);
    expect(result.verdict).toBe('REJECT');
    expect(result.reason).toContain('CONSENSUS_REJECTED');
  });

  it('blocks entry when liquidity sweep check fails in decisionTrace', async () => {
    const port = createMockPort();
    const params: AutoEntryParams = {
      symbol: 'BTCUSDT',
      isReal: false,
      marketInput: baseShortInput,
      calculatedAmount: 100,
      leverage: 5,
      currentSig: {
        symbol: 'BTCUSDT',
        decisionTrace: {
          passedConsensus: true,
          consensusScore: 85,
          factors: [
            { name: 'LIQUIDITY_SWEEP', passed: false }
          ]
        }
      } as any
    };

    const result = await runCanonicalAutoEntry(params, port);
    expect(result.executed).toBe(false);
    expect(result.verdict).toBe('REJECT');
    expect(result.reason).toContain('LIQUIDITY_SWEEP_UNCONFIRMED');
  });

  it('approves entry when high-conviction trend setup satisfies dynamic requiredScore (e.g. 70 >= 68)', async () => {
    const port = createMockPort();
    const params: AutoEntryParams = {
      symbol: 'BTCUSDT',
      isReal: false,
      marketInput: baseShortInput,
      calculatedAmount: 100,
      leverage: 5,
      currentSig: {
        symbol: 'BTCUSDT',
        decisionTrace: {
          passedConsensus: true,
          consensusScore: 70,
          requiredScore: 68,
          verdict: 'APPROVE_SHORT',
          factors: [
            { name: 'LIQUIDITY_SWEEP', passed: true },
            { name: 'WICK_REJECTION', passed: true }
          ]
        }
      } as any
    };

    const result = await runCanonicalAutoEntry(params, port);
    expect(result.executed).toBe(true);
    expect(result.status).toBe('OPEN');
  });

  it('rejects entry when score is below dynamic requiredScore (e.g. 65 < 68)', async () => {
    const port = createMockPort();
    const params: AutoEntryParams = {
      symbol: 'BTCUSDT',
      isReal: false,
      marketInput: baseShortInput,
      calculatedAmount: 100,
      leverage: 5,
      currentSig: {
        symbol: 'BTCUSDT',
        decisionTrace: {
          passedConsensus: true,
          consensusScore: 65,
          requiredScore: 68,
          verdict: 'APPROVE_SHORT'
        }
      } as any
    };

    const result = await runCanonicalAutoEntry(params, port);
    expect(result.executed).toBe(false);
    expect(result.verdict).toBe('REJECT');
    expect(result.reason).toContain('CONSENSUS_REJECTED');
    expect(result.reason).toContain('< 68');
  });

  describe('P0-1 Fail-closed AutoEntry lifecycle and orderId lineage invariants', () => {
    it('11 & 15. Confirmed OPEN persists PENDING_OPEN before exchange call, then OPEN with exact orderId across trade and decisionBundle', async () => {
      const port = createMockPort();
      const callSequence: string[] = [];
      const origSave = port.saveTradeDB;
      port.saveTradeDB = vi.fn(async (trade: any, immediate?: boolean) => {
        callSequence.push(`save:${trade.status}`);
        return origSave(trade, immediate);
      });
      port.executeRealOpenOnExchange = vi.fn(async () => {
        callSequence.push('exchange:open');
        return {
          success: true,
          entryPrice: 65123.4,
          orderId: 'weex-ord-confirmed-77',
          entryExecution: {
            orderId: 'weex-ord-confirmed-77', fillCount: 1, filledContracts: 2,
            averageFillPrice: 65123.4, firstFillAt: 1000, lastFillAt: 1000,
            notionalUsd: 130246.8, notionalStatus: 'CONFIRMED' as const,
            feeUsd: 0.1, feeStatus: 'CONFIRMED' as const, raw: { apiSecret: 'LEAK_ENTRY_SECRET' }
          }
        };
      });

      const decisionBundle: any = { correlationId: 'corr_p01_11', events: [] };
      const result = await runCanonicalAutoEntry(
        {
          symbol: 'BTCUSDT',
          isReal: true,
          marketInput: baseShortInput,
          calculatedAmount: 100,
          leverage: 5,
          stopLoss: 66000,
          takeProfit: 62000,
          decisionBundle
        },
        port
      );

      expect(result.executed).toBe(true);
      expect(result.status).toBe('OPEN');
      expect(result.trade.exchangeOrderId).toBe('weex-ord-confirmed-77');
      expect(result.trade.entryExecution).toMatchObject({
        orderId: 'weex-ord-confirmed-77', notionalUsd: 130246.8, notionalStatus: 'CONFIRMED',
        feeUsd: 0.1, feeStatus: 'CONFIRMED'
      });
      expect(result.trade.entryExecution.raw).toBeUndefined();
      expect(port.savedTrades.at(-1).entryExecution).toEqual(result.trade.entryExecution);
      expect(JSON.stringify(result.trade)).not.toContain('LEAK_ENTRY_SECRET');
      expect(decisionBundle.lifecycleStatus).toBe('OPEN');
      expect(decisionBundle.tradeResult.orderId).toBe('weex-ord-confirmed-77');
      expect(decisionBundle.tradeResult.status).toBe('OPEN');
      expect(result.trade.history.map((h: any) => h.type)).toEqual(['PENDING_OPEN', 'OPEN']);
      expect(callSequence[0]).toBe('save:PENDING_OPEN');
      expect(callSequence[1]).toBe('exchange:open');
      expect(callSequence[2]).toBe('save:OPEN');
      expect(port.setRealTradeSlTpOnExchange).toHaveBeenCalledTimes(1);
    });

    it('12. AutoEntry receiving success=true WITHOUT orderId fails closed to OPEN_UNKNOWN and skips SL/TP', async () => {
      const port = createMockPort();
      port.executeRealOpenOnExchange = vi.fn().mockResolvedValue({ success: true, entryPrice: 65000 });
      const decisionBundle: any = { correlationId: 'corr_p01_12', events: [] };

      const result = await runCanonicalAutoEntry(
        {
          symbol: 'BTCUSDT',
          isReal: true,
          marketInput: baseShortInput,
          calculatedAmount: 100,
          leverage: 5,
          stopLoss: 66000,
          takeProfit: 62000,
          decisionBundle
        },
        port
      );

      expect(result.executed).toBe(false);
      expect(result.status).toBe('OPEN_UNKNOWN');
      expect(result.trade.status).toBe('OPEN_UNKNOWN');
      expect(result.trade.needsReconciliation).toBe(true);
      expect(result.trade.closeTime).toBeUndefined();
      expect(result.trade.closePrice).toBeUndefined();
      expect(result.trade.pnl).toBeUndefined();
      expect(decisionBundle.lifecycleStatus).toBe('OPEN_UNKNOWN');
      expect(decisionBundle.tradeResult.status).toBe('OPEN_UNKNOWN');
      expect(decisionBundle.tradeResult.needsReconciliation).toBe(true);
      expect(port.setRealTradeSlTpOnExchange).not.toHaveBeenCalled();
    });

    it('13. AutoEntry receiving ORDER_OUTCOME_UNKNOWN with known orderId preserves orderId across trade & decisionBundle and skips SL/TP', async () => {
      const port = createMockPort();
      port.executeRealOpenOnExchange = vi.fn().mockResolvedValue({
        success: false,
        needsReconciliation: true,
        reason: 'ORDER_OUTCOME_UNKNOWN',
        orderId: 'weex-ord-unk-55',
        error: 'fetchOrder failed after createOrder'
      });
      const decisionBundle: any = { correlationId: 'corr_p01_13', events: [] };

      const result = await runCanonicalAutoEntry(
        {
          symbol: 'BTCUSDT',
          isReal: true,
          marketInput: baseShortInput,
          calculatedAmount: 100,
          leverage: 5,
          stopLoss: 66000,
          takeProfit: 62000,
          decisionBundle
        },
        port
      );

      expect(result.executed).toBe(false);
      expect(result.status).toBe('OPEN_UNKNOWN');
      expect(result.trade.status).toBe('OPEN_UNKNOWN');
      expect(result.trade.needsReconciliation).toBe(true);
      expect(result.trade.exchangeOrderId).toBe('weex-ord-unk-55');
      expect(result.trade.closeTime).toBeUndefined();
      expect(result.trade.closePrice).toBeUndefined();
      expect(result.trade.pnl).toBeUndefined();
      expect(decisionBundle.lifecycleStatus).toBe('OPEN_UNKNOWN');
      expect(decisionBundle.tradeResult).toMatchObject({
        status: 'OPEN_UNKNOWN',
        orderId: 'weex-ord-unk-55',
        needsReconciliation: true
      });
      expect(port.setRealTradeSlTpOnExchange).not.toHaveBeenCalled();
    });

    it('14. AutoEntry receiving explicit INSUFFICIENT_MARGIN transitions to CANCELLED without needsReconciliation', async () => {
      const port = createMockPort();
      port.executeRealOpenOnExchange = vi.fn().mockResolvedValue({
        success: false,
        needsReconciliation: false,
        reason: 'INSUFFICIENT_MARGIN',
        error: 'INSUFFICIENT_MARGIN'
      });
      const decisionBundle: any = { correlationId: 'corr_p01_14', events: [] };

      const result = await runCanonicalAutoEntry(
        {
          symbol: 'BTCUSDT',
          isReal: true,
          marketInput: baseShortInput,
          calculatedAmount: 100,
          leverage: 5,
          decisionBundle
        },
        port
      );

      expect(result.executed).toBe(false);
      expect(result.status).toBe('CANCELLED');
      expect(result.trade.status).toBe('CANCELLED');
      expect(result.trade.needsReconciliation).toBe(false);
      expect(decisionBundle.lifecycleStatus).toBe('CANCELLED');
      expect(decisionBundle.tradeResult.needsReconciliation).toBe(false);
      expect(port.setRealTradeSlTpOnExchange).not.toHaveBeenCalled();
    });

    it('P0-1b. Unmarked failure {success:false, error:"ETIMEDOUT: socket hang up"} transitions to OPEN_UNKNOWN (never CANCELLED)', async () => {
      const port = createMockPort();
      port.executeRealOpenOnExchange = vi.fn().mockResolvedValue({
        success: false,
        error: 'ETIMEDOUT: socket hang up'
      });
      const decisionBundle: any = { correlationId: 'corr_p01b_unmarked', events: [] };

      const result = await runCanonicalAutoEntry(
        {
          symbol: 'BTCUSDT',
          isReal: true,
          marketInput: baseShortInput,
          calculatedAmount: 100,
          leverage: 5,
          stopLoss: 66000,
          takeProfit: 62000,
          decisionBundle
        },
        port
      );

      expect(result.executed).toBe(false);
      expect(result.status).toBe('OPEN_UNKNOWN');
      expect(result.trade.status).toBe('OPEN_UNKNOWN');
      expect(result.trade.needsReconciliation).toBe(true);
      expect(decisionBundle.lifecycleStatus).toBe('OPEN_UNKNOWN');
      expect(decisionBundle.tradeResult.status).toBe('OPEN_UNKNOWN');
      expect(decisionBundle.tradeResult.needsReconciliation).toBe(true);
      expect(port.setRealTradeSlTpOnExchange).not.toHaveBeenCalled();
    });

    it('P0-1b. Missing actual fill price even with success=true transitions to OPEN_UNKNOWN with orderId preserved', async () => {
      const port = createMockPort();
      port.executeRealOpenOnExchange = vi.fn().mockResolvedValue({
        success: true,
        orderId: 'weex-ord-missing-price-1',
        entryPrice: 0
      });
      const decisionBundle: any = { correlationId: 'corr_p01b_noprice', events: [] };

      const result = await runCanonicalAutoEntry(
        {
          symbol: 'BTCUSDT',
          isReal: true,
          marketInput: baseShortInput,
          calculatedAmount: 100,
          leverage: 5,
          decisionBundle
        },
        port
      );

      expect(result.executed).toBe(false);
      expect(result.status).toBe('OPEN_UNKNOWN');
      expect(result.trade.exchangeOrderId).toBe('weex-ord-missing-price-1');
      expect(result.trade.needsReconciliation).toBe(true);
      expect(decisionBundle.tradeResult.orderId).toBe('weex-ord-missing-price-1');
      expect(decisionBundle.tradeResult.needsReconciliation).toBe(true);
    });

    it('P0-1b. Sanitizes and persists accountOutcomes across pendingTrade, tradeResult, and reconciliationMetadata without sensitive fields', async () => {
      const port = createMockPort();
      port.executeRealOpenOnExchange = vi.fn().mockResolvedValue({
        success: false,
        orderId: 'acc1-ord-10',
        needsReconciliation: true,
        reason: 'ORDER_OUTCOME_UNKNOWN',
        error: 'Mixed account execution',
        accountOutcomes: [
          {
            accountName: 'Main',
            exchange: 'weex',
            success: true,
            orderId: 'acc1-ord-10',
            entryPrice: 65010,
            needsReconciliation: false,
            apiKey: 'LEAK_API_KEY',
            apiSecret: 'LEAK_SECRET',
            password: 'LEAK_PASSWORD',
            config: { nested: 'LEAK_CFG' },
            client: { raw: 'LEAK_CLIENT' },
            data: { info: 'RAW_PAYLOAD' }
          } as any,
          {
            accountName: 'Copy1',
            exchange: 'weex',
            success: false,
            needsReconciliation: true,
            reason: 'ORDER_OUTCOME_UNKNOWN',
            error: { message: 'ETIMEDOUT copy', headers: { Authorization: 'Bearer SECRET' } } as any
          }
        ]
      });
      const decisionBundle: any = { correlationId: 'corr_p01b_multi_sanitized', events: [] };

      const result = await runCanonicalAutoEntry(
        {
          symbol: 'BTCUSDT',
          isReal: true,
          marketInput: baseShortInput,
          calculatedAmount: 100,
          leverage: 5,
          decisionBundle
        },
        port
      );

      expect(result.status).toBe('OPEN_UNKNOWN');
      expect(result.trade.accountOutcomes).toHaveLength(2);
      expect(decisionBundle.tradeResult.accountOutcomes).toHaveLength(2);
      expect(decisionBundle.reconciliationMetadata.accountOutcomes).toHaveLength(2);

      const serialized = JSON.stringify({ trade: result.trade, decisionBundle });
      expect(serialized).not.toContain('LEAK_API_KEY');
      expect(serialized).not.toContain('LEAK_SECRET');
      expect(serialized).not.toContain('LEAK_PASSWORD');
      expect(serialized).not.toContain('LEAK_CFG');
      expect(serialized).not.toContain('LEAK_CLIENT');
      expect(serialized).not.toContain('RAW_PAYLOAD');
      expect(serialized).not.toContain('Bearer SECRET');
    });

    it('17. Virtual SPOT and FUTURES OPEN continue working without requiring exchange orderId', async () => {
      const port = createMockPort();
      const resSpot = await runCanonicalAutoEntry(
        {
          symbol: 'SOLUSDT',
          isReal: false,
          marketInput: baseLongInput,
          calculatedAmount: 50,
          leverage: 1
        },
        port
      );

      expect(resSpot.executed).toBe(true);
      expect(resSpot.status).toBe('OPEN');
      expect(resSpot.trade.exchangeOrderId).toBeUndefined();
      expect(port.executeRealOpenOnExchange).not.toHaveBeenCalled();
    });
  });
});

