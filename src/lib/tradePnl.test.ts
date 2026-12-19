import { describe, expect, it } from 'vitest';
import { getUnifiedTradeClosePnl } from '../../server/quant.ts';
import { DEFAULT_COST_MODEL } from '../../server/services/costModel.ts';
import {
  calculateEstimatedTradePnl,
  DEFAULT_TRADE_COST_MODEL,
  normalizeTradeCostModel
} from './tradePnl.ts';

describe('Client open-trade PnL parity with server close PnL', () => {
  it('uses the same default cost model as the server', () => {
    expect(DEFAULT_TRADE_COST_MODEL).toMatchObject({
      feeRatePerSide: DEFAULT_COST_MODEL.feeRatePerSide,
      slippageRoundTrip: DEFAULT_COST_MODEL.slippageRoundTrip,
      version: DEFAULT_COST_MODEL.version
    });
  });

  it.each([
    { side: 'LONG', entryPrice: 100, currentPrice: 102, amount: 10, leverage: 2 },
    { side: 'SHORT', entryPrice: 100, currentPrice: 102, amount: 10, leverage: 2 },
    { side: 'LONG', entryPrice: 2000, currentPrice: 2100, amount: 200, leverage: 5 },
    { side: 'SHORT', entryPrice: 0.089714, currentPrice: 0.08922, amount: 10, leverage: 2 }
  ])('matches every server PnL component for $side $entryPrice → $currentPrice', (sample) => {
    const server = getUnifiedTradeClosePnl(
      sample.side,
      sample.entryPrice,
      sample.currentPrice,
      sample.amount,
      sample.leverage,
      DEFAULT_COST_MODEL
    );
    const client = calculateEstimatedTradePnl(
      sample.side,
      sample.entryPrice,
      sample.currentPrice,
      sample.amount,
      sample.leverage,
      DEFAULT_TRADE_COST_MODEL
    );

    expect(client.pnlUsd).toBeCloseTo(server.pnlUsd, 12);
    expect(client.pnlPercent).toBeCloseTo(server.pnlPercent, 12);
    expect(client.grossPnlUsd).toBeCloseTo(server.grossPnlUsd, 12);
    expect(client.feeUsd).toBeCloseTo(server.feeUsd, 12);
    expect(client.slippageUsd).toBeCloseTo(server.slippageUsd, 12);
    expect(client.leveragedPct).toBeCloseTo(server.leveragedPct, 12);
  });

  it('matches the server with a custom effective cost model', () => {
    const custom = normalizeTradeCostModel({
      feeRatePerSide: 0.001,
      slippageRoundTrip: 0.0002,
      version: 7,
      slippageTierModelEnabled: true
    });
    const server = getUnifiedTradeClosePnl('SHORT', 100, 98, 7, 3, custom);
    const client = calculateEstimatedTradePnl('SHORT', 100, 98, 7, 3, custom);

    expect(client.pnlUsd).toBeCloseTo(server.pnlUsd, 12);
    expect(client.pnlPercent).toBeCloseTo(server.pnlPercent, 12);
    expect(client.pnlUsd).toBeCloseTo(0.3738, 12);
    expect(client.pnlPercent).toBeCloseTo(5.34, 12);
  });

  it('does not invent costs or breakeven market PnL when no actual price exists', () => {
    const result = calculateEstimatedTradePnl(
      'LONG',
      100,
      100,
      10,
      2,
      DEFAULT_TRADE_COST_MODEL,
      false
    );

    expect(result).toEqual({
      pnlUsd: 0,
      pnlPercent: 0,
      grossPnlUsd: 0,
      feeUsd: 0,
      slippageUsd: 0,
      leveragedPct: 0
    });
  });

  it('falls back field-by-field for an invalid effective config payload', () => {
    expect(normalizeTradeCostModel({
      feeRatePerSide: -1,
      slippageRoundTrip: Number.NaN,
      version: 'invalid'
    })).toEqual(DEFAULT_TRADE_COST_MODEL);
  });
});
