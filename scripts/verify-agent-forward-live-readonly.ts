import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ccxt from 'ccxt';
import { AtomicStateStore } from '../server/atomicDbSaver.ts';
import {
  AgentForwardEvaluationService,
  buildForwardEvaluationSeed,
  prepareForwardCandles,
  type AgentForwardEvaluationSeed
} from '../server/services/agentForwardEvaluationService.ts';
import { fetchGapCandles } from '../server/services/gapCandleFetcher.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function assert(condition: any, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function readHours(): number {
  const index = process.argv.indexOf('--hours');
  const hours = index >= 0 ? Number(process.argv[index + 1]) : 1;
  if (![1, 12, 24].includes(hours)) throw new Error('ALLOWED_HORIZONS_ARE_1_12_24');
  return hours;
}

function makeBundle(seed: AgentForwardEvaluationSeed, correlationId: string, rejected: boolean) {
  const prefix = rejected ? 'live-rejected' : 'live-accepted';
  const common = {
    correlationId,
    signalId: `${prefix}-signal`,
    proposedTradeId: `${prefix}-proposal`,
    strategyId: 'live-readonly-synthetic',
    strategyVersion: '1.0.0',
    confidence: 80,
    decisionSource: 'RULE_ENGINE',
    rationale: 'historical synthetic read-only verification',
    createdAt: seed.decisionTime,
    status: 'OK'
  };
  return {
    correlationId,
    signalId: common.signalId,
    proposedTradeId: common.proposedTradeId,
    strategyId: common.strategyId,
    strategyVersion: common.strategyVersion,
    timestamp: seed.decisionTime,
    verdict: rejected ? 'VETO' : 'APPROVE',
    tradeIntent: { isReal: false },
    hunterEnvelope: {
      ...common,
      decisionId: `${prefix}-hunter`,
      agentName: 'HUNTER',
      action: 'APPROVE',
      approved: true
    },
    bearEnvelope: {
      ...common,
      decisionId: `${prefix}-bear`,
      agentName: 'BEAR',
      action: rejected ? 'REJECT' : 'APPROVE',
      approved: !rejected
    },
    committeeEnvelope: {
      ...common,
      decisionId: `${prefix}-committee`,
      agentName: 'COMMITTEE',
      action: rejected ? 'REJECT' : 'APPROVE',
      approved: !rejected,
      decisionSource: 'COMMITTEE',
      agentDecisionIds: [`${prefix}-hunter`, `${prefix}-bear`]
    },
    forwardEvaluationSeed: seed,
    forwardEvaluationStatus: 'PENDING'
  };
}

async function main() {
  if (process.env.ALLOW_PUBLIC_WEEX_READ_ONLY !== '1') {
    throw new Error('SET_ALLOW_PUBLIC_WEEX_READ_ONLY_1_FOR_PUBLIC_NETWORK_VERIFICATION');
  }

  const hours = readHours();
  const anchorTimeframe = hours === 24 ? '5m' : '1m';
  const anchorTfMs = hours === 24 ? 5 * MINUTE : MINUTE;
  const anchorLimit = hours === 1 ? 200 : hours === 12 ? 800 : 400;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-forward-live-readonly-'));

  // Deliberately do not inherit API keys, secret, passphrase, trading store,
  // runtime settings or the user's durable journal.
  const exchange = new ccxt.weex({
    enableRateLimit: true,
    timeout: 30000,
    headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json' }
  });

  try {
    const markets = await exchange.loadMarkets();
    const symbol = markets['BTC/USDT:USDT'] ? 'BTC/USDT:USDT' : 'BTC/USDT';
    const recent = await exchange.fetchOHLCV(symbol, anchorTimeframe, undefined, anchorLimit);
    const nowTs = Date.now();
    const closed = recent.filter(candle => candle[0] + anchorTfMs <= nowTs);
    const requiredAnchorBars = hours * HOUR / anchorTfMs + 2;
    assert(closed.length >= requiredAnchorBars, 'NOT_ENOUGH_RECENT_PUBLIC_CANDLES');

    const targetEnd = closed[closed.length - 1][0];
    const decisionTime = targetEnd - hours * HOUR;
    const decisionCandle = recent.find(candle => candle[0] === decisionTime);
    assert(decisionCandle, 'DECISION_ANCHOR_NOT_FOUND');
    const entryPrice = decisionCandle[1];
    const settings = {
      maxLifetimeHours: hours,
      enableTrailingStop: false,
      enableStagnationTimeout: false,
      allowEmergencyMaxLifetime: true,
      costModel: { feeRatePerSide: 0.0006, slippageRoundTrip: 0.0004, version: 2 }
    };

    const makeSeed = (correlationId: string, side: 'LONG' | 'SHORT') => {
      const seed = buildForwardEvaluationSeed({
        correlationId,
        decisionTime,
        symbol,
        isReal: false,
        marketType: 'FUTURES',
        side,
        entryPrice,
        amount: 0.001,
        leverage: 1,
        stopLoss: side === 'LONG' ? entryPrice * 0.98 : entryPrice * 1.02,
        takeProfit: side === 'LONG' ? entryPrice * 1.02 : entryPrice * 0.98,
        tpStages: [],
        gridOrders: [],
        nonAgentGateApproved: true,
        exitLogicVersion: 2
      }, settings);
      assert(seed, 'SEED_BUILD_FAILED');
      return seed;
    };

    const acceptedSeed = makeSeed('live-accepted-correlation', 'LONG');
    const rejectedSeed = makeSeed('live-rejected-correlation', 'SHORT');
    const accepted = makeBundle(acceptedSeed, 'live-accepted-correlation', false);
    const rejected = makeBundle(rejectedSeed, 'live-rejected-correlation', true);
    const fetches: any[] = [];

    const service = new AgentForwardEvaluationService({
      journalStore: new AtomicStateStore(path.join(tempDir, 'journal.json')),
      getExchange: () => exchange,
      fetchCandles: async (publicExchange, fetchSymbol, fromTs, toTs) => {
        const fetched = await fetchGapCandles(publicExchange, fetchSymbol, fromTs, toTs);
        const candles = fetched.candles || [];
        const prepared = fetched.ok
          ? prepareForwardCandles(acceptedSeed, candles, fetched.timeframe, nowTs, fetched.complete !== false)
          : null;
        fetches.push({
          ok: fetched.ok,
          complete: fetched.complete,
          timeframe: fetched.timeframe,
          count: candles.length,
          firstOpenTime: candles[0] ? new Date(candles[0][0]).toISOString() : null,
          lastOpenTime: candles.length ? new Date(candles[candles.length - 1][0]).toISOString() : null,
          exactClosedCoverage: Boolean(prepared)
        });
        return fetched;
      },
      maxBatch: 4
    });

    const result = await service.runOnce([accepted, rejected], nowTs);
    assert(result.completed === 2 && result.failed === 0, 'LIVE_EVALUATION_FAILED');
    assert(result.mirrored === 0, 'UNEXPECTED_TRADING_MIRROR');

    const records = service.getRecords();
    for (const record of records) {
      assert(record.status === 'COMPLETE', 'INCOMPLETE_RECORD');
      const outcomes = record.agentAblationOutcomes;
      assert(outcomes && Object.keys(outcomes.outcomes).length === 3, 'INCOMPLETE_ABLATION_SET');
      assert(Object.values(outcomes.outcomes).every(Number.isFinite), 'NON_FINITE_OUTCOME');
      assert(
        outcomes.executionEffects === 'OBSERVATION_ONLY_NO_ORDERS_BALANCE_OR_TRADING_MUTATIONS',
        'EXECUTION_EFFECTS_MISMATCH'
      );
    }

    const rejectedRecord = records.find(record => record.correlationId === rejected.correlationId);
    assert(rejectedRecord?.agentAblationOutcomes?.details.WITHOUT_HUNTER.kind === 'NO_TRADE_BY_VARIANT', 'BEAR_VETO_ABLATION_MISMATCH');
    assert(rejectedRecord.agentAblationOutcomes.details.WITHOUT_BEAR.kind === 'SIMULATED_CLOSED_OHLCV', 'MISSING_WITHOUT_BEAR_SIMULATION');
    assert(rejectedRecord.agentAblationOutcomes.details.WITHOUT_AGENTS.kind === 'SIMULATED_CLOSED_OHLCV', 'MISSING_WITHOUT_AGENTS_SIMULATION');

    const replay = await service.runOnce([accepted, rejected], nowTs);
    assert(replay.evaluated === 0 && replay.completed === 0, 'NON_IDEMPOTENT_REPLAY');
    const serialized = JSON.stringify(records);
    assert(!serialized.includes('apiSecret') && !serialized.includes('passphrase') && !serialized.includes('apiKey'), 'CREDENTIAL_FIELD_LEAK');
    assert(!exchange.apiKey && !exchange.secret && !exchange.password, 'PUBLIC_CLIENT_HAS_CREDENTIALS');

    console.log(JSON.stringify({
      verification: 'PUBLIC_WEEX_LIVE_READ_ONLY_WITH_HISTORICAL_SYNTHETIC_DECISIONS',
      agentEffectivenessProven: false,
      decisionTime: new Date(decisionTime).toISOString(),
      horizonEndTime: new Date(targetEnd).toISOString(),
      publicMarketCount: Object.keys(markets).length,
      credentialsConfigured: false,
      tradingStoreProvided: false,
      result,
      idempotentReplay: true,
      fetches,
      records: records.map(record => ({
        correlationId: record.correlationId,
        status: record.status,
        timeframe: record.agentAblationOutcomes?.timeframe,
        kinds: Object.fromEntries(
          Object.entries(record.agentAblationOutcomes?.details || {}).map(([key, value]) => [key, value.kind])
        ),
        reasonCodes: Object.fromEntries(
          Object.entries(record.agentAblationOutcomes?.details || {}).map(([key, value]) => [key, value.reasonCode])
        )
      }))
    }, null, 2));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error?.stack || error);
  process.exit(1);
});
