import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { evaluateExpectedNetEntry, evaluateClusterConcentration } from './riskRewardGuard.ts';
import { RealRiskGuard } from './realRiskGuard.ts';

const costModel = { feeRatePerSide: 0.0006, slippageRoundTrip: 0.0004, version: 2 };
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('riskRewardGuard', () => {
  it('approves targets that exceed full costs and rejects targets below costs', () => {
    const approved = evaluateExpectedNetEntry({ side: 'LONG', entryPrice: 100, takeProfit: 110, leverage: 1, costModel });
    expect(approved.approved).toBe(true);
    expect(approved.expectedNetPct).toBeCloseTo(9.84, 6);

    const rejected = evaluateExpectedNetEntry({ side: 'LONG', entryPrice: 100, takeProfit: 100.1, leverage: 1, costModel });
    expect(rejected.approved).toBe(false);
    expect(rejected.reason).toBe('EXPECTED_NET_BELOW_COSTS');

    const short = evaluateExpectedNetEntry({ side: 'SHORT', entryPrice: 100, takeProfit: 90, leverage: 1, costModel });
    expect(short.approved).toBe(true);
    expect(short.expectedNetPct).toBeCloseTo(9.84, 6);
  });

  it('rejects invalid TP geometry instead of accepting a fabricated reward', () => {
    const result = evaluateExpectedNetEntry({ side: 'SHORT', entryPrice: 100, takeProfit: 110, leverage: 1, costModel });
    expect(result.approved).toBe(false);
    expect(result.reason).toBe('INVALID_TP_GEOMETRY');
  });

  it('caps concentration of the same signal family and side', () => {
    const openRealTrades = [{
      isReal: true,
      status: 'OPEN',
      side: 'LONG',
      signalFamily: 'SAR REVERSAL',
      entryPrice: 100,
      stopLoss: 90,
      amount: 10,
      margin: 10,
      leverage: 1
    }];
    const allowed = evaluateClusterConcentration({
      side: 'LONG', signalFamily: 'SAR REVERSAL', openRealTrades,
      additionalRiskUsd: 1.02, equityUsd: 150
    });
    expect(allowed.approved).toBe(true);
    expect(allowed.clusterRiskPct).toBeCloseTo(1.36, 6);

    const rejected = evaluateClusterConcentration({
      side: 'LONG', signalFamily: 'SAR REVERSAL', openRealTrades,
      additionalRiskUsd: 2, equityUsd: 150
    });
    expect(rejected.approved).toBe(false);
    expect(rejected.reason).toBe('real_guard_cluster_concentration');
  });

  it('enforces concentration through RealRiskGuard sizing', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'risk-reward-guard-'));
    tempDirs.push(directory);
    const guard = new RealRiskGuard({ stateFilePath: path.join(directory, 'risk.json') });
    guard.updateEquity(150, Date.now());
    const openRealTrades = [{
      isReal: true,
      status: 'OPEN',
      side: 'LONG',
      signalFamily: 'SAR REVERSAL',
      entryPrice: 100,
      stopLoss: 90,
      amount: 10,
      margin: 10,
      leverage: 1
    }];
    const approved = guard.sizeAndApproveRealTrade({
      marginUsd: 10, leverage: 1, slDistFrac: 0.1, openRealTrades,
      side: 'LONG', signalFamily: 'SAR REVERSAL'
    });
    expect(approved.approved).toBe(true);
    expect(approved.clusterRiskPct).toBeCloseTo(1.36, 6);

    const rejected = guard.sizeAndApproveRealTrade({
      marginUsd: 15, leverage: 1, slDistFrac: 0.1,
      openRealTrades: [...openRealTrades, { ...openRealTrades[0], id: 'second' }],
      side: 'LONG', signalFamily: 'SAR REVERSAL'
    });
    expect(rejected.approved).toBe(false);
    expect(rejected.reason).toBe('real_guard_cluster_concentration');
  });
});
