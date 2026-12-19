import http from 'node:http';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExchangePingHealth } from '../services/exchangeExecutionService.ts';
import type { HttpObservabilitySnapshot } from '../services/httpObservabilityService.ts';
import { createSystemRouter, type SystemRouterContext } from './systemRoutes.ts';

const servers: http.Server[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => {
    server.close(() => resolve());
  })));
});

function pingHealth(status: ExchangePingHealth['status']): ExchangePingHealth {
  return {
    status,
    configured: status !== 'NOT_CONFIGURED',
    currentPingMs: status === 'HEALTHY' ? 12 : null,
    lastAttemptAt: status === 'NOT_CONFIGURED' || status === 'NEVER_MEASURED' ? null : 1000,
    lastSuccessAt: status === 'HEALTHY' ? 1000 : null,
    lastFailureAt: status === 'FAILED' ? 1000 : null,
    consecutiveFailures: status === 'FAILED' ? 1 : 0,
    lastErrorCode: status === 'FAILED' ? 'PING_REQUEST_FAILED' : null
  };
}

const httpSnapshot: HttpObservabilitySnapshot = {
  startedAt: 100,
  uptimeSec: 5,
  totalRequests: 4,
  inFlightRequests: 0,
  completedRequests: 4,
  abortedRequests: 0,
  clientErrorResponses: 1,
  serverErrorResponses: 0,
  slowRequests: 0,
  slowRequestThresholdMs: 5000,
  averageDurationMs: 2.5,
  maxDurationMs: 4,
  lastRequestAt: 200,
  lastCompletedAt: 200,
  responsesByStatusClass: { '1xx': 0, '2xx': 3, '3xx': 0, '4xx': 1, '5xx': 0 },
  recentErrors: []
};

function createContext(getPing: () => ExchangePingHealth): SystemRouterContext {
  return {
    getVirtualTrades: () => [],
    getKnowledgeBase: () => [],
    getGlobalSettings: () => ({}),
    getCachedDB: () => ({}),
    requestDBSave: vi.fn(),
    streamEmitter: { emit: vi.fn(() => true) },
    queryStructuredLogs: () => ({ total: 0, limit: 100, offset: 0, logs: [] }),
    getCurrentExchangePingMs: () => getPing().currentPingMs,
    getExchangePingHistory: () => [],
    getExchangePingHealth: getPing,
    getHttpObservability: () => httpSnapshot,
    getProlivPeaks: () => [],
    getAiCommitteeCache: () => ({}),
    getSignalsCache: () => ({ data: [], marketRegime: 'FLAT' }),
    getPendingFrontendAiTasks: () => [],
    setPendingFrontendAiTasks: vi.fn(),
    getDatabaseRevision: () => 7,
    getEventLoopLagMs: () => 1.25,
    getServerStartTime: () => Date.now() - 5000,
    getLatencyInfo: () => ({ weexLatencyMs: 30 }),
    getAiGatewayHealth: () => ({
      serverKeyConfigured: true,
      geminiKeyConfigured: true,
      deepseekKeyConfigured: false,
      lastSuccessAt: null,
      aiFallbackCountTotal: 1,
      aiFallbackCountLastHour: 1,
      cooldownActive: true,
      cooldownUntil: Date.now() + 1000,
      lastError: {
        status: 429,
        code: 'RATE_LIMIT',
        message: 'synthetic quota state',
        model: 'test-model',
        at: Date.now()
      },
      dailyBudget: { enabled: false, usedTotal: 0, limit: 20 }
    })
  };
}

async function listen(context: SystemRouterContext): Promise<number> {
  const app = express();
  app.use('/api', createSystemRouter(context));
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as { port: number }).port;
}

describe('system observability routes', () => {
  it('returns detailed runtime, HTTP and exchange health without inventing connectivity', async () => {
    vi.stubEnv('AUTH_MODE', 'disabled');
    const port = await listen(createContext(() => pingHealth('FAILED')));
    const response = await fetch(`http://127.0.0.1:${port}/api/system/status`);
    expect(response.status).toBe(200);
    const body = await response.json();

    expect(body.exchangePing).toMatchObject({ status: 'FAILED', currentPingMs: null });
    expect(body.http).toEqual(httpSnapshot);
    expect(body.runtime).toMatchObject({
      nodeVersion: process.version,
      eventLoopLagMs: 1.25,
      databaseRevision: 7
    });
    expect(body.runtime.memoryBytes.rss).toBeGreaterThan(0);
    expect(body.aiFallbackActive).toBe(true);
    expect(body.aiFallbackReason).toBe('QUOTA_429');
  });

  it('reports ONLINE only after a healthy measurement and identifies offline test mode', async () => {
    vi.stubEnv('AUTH_MODE', 'disabled');
    vi.stubEnv('OFFLINE_MODE', '0');
    vi.stubEnv('TEST_MODE', '0');
    let current = pingHealth('HEALTHY');
    const port = await listen(createContext(() => current));
    const readConnectivity = async () => {
      const response = await fetch(`http://127.0.0.1:${port}/api/pipeline-audit`);
      expect(response.status).toBe(200);
      const body = await response.json();
      return body.audit.connectivity;
    };

    await expect(readConnectivity()).resolves.toMatchObject({ status: 'ONLINE', currentPingMs: 12 });
    current = pingHealth('FAILED');
    await expect(readConnectivity()).resolves.toMatchObject({ status: 'FAILED', currentPingMs: null });
    current = pingHealth('NEVER_MEASURED');
    await expect(readConnectivity()).resolves.toMatchObject({ status: 'NEVER_MEASURED', currentPingMs: null });
    vi.stubEnv('OFFLINE_MODE', '1');
    await expect(readConnectivity()).resolves.toMatchObject({ status: 'OFFLINE_TEST_MODE' });
  });

  it('exposes actual cross-section consistency without copying raw trade secrets', async () => {
    vi.stubEnv('AUTH_MODE', 'disabled');
    const context = createContext(() => pingHealth('NEVER_MEASURED'));
    context.getCachedDB = () => ({
      stateRevision: 11,
      trades: [{
        id: 'trade_active_without_bundle',
        status: 'OPEN',
        correlationId: 'corr_active_without_bundle',
        apiSecret: 'RAW_STATE_SECRET'
      }],
      decisionBundles: []
    });
    const port = await listen(context);

    const pipelineResponse = await fetch(`http://127.0.0.1:${port}/api/pipeline-audit`);
    const pipelineBody = await pipelineResponse.json();
    expect(pipelineBody.audit.pipelineStatus).toBe('DEGRADED');
    expect(pipelineBody.audit.dataConsistency).toMatchObject({
      status: 'CONFLICTS_DETECTED',
      stateRevision: 11,
      summary: { errors: 1 }
    });

    const response = await fetch(`http://127.0.0.1:${port}/api/system/ecosystem-consistency`);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data.issues).toEqual([
      expect.objectContaining({
        severity: 'ERROR',
        code: 'ACTIVE_TRADE_DECISION_MISSING',
        tradeId: 'trade_active_without_bundle',
        correlationId: 'corr_active_without_bundle'
      })
    ]);
    expect(JSON.stringify(body)).not.toContain('RAW_STATE_SECRET');
  });
});
