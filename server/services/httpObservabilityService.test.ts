import { EventEmitter } from 'node:events';
import http from 'node:http';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getStructuredLogs } from '../utils/logger.ts';
import { HttpObservabilityService } from './httpObservabilityService.ts';

const servers: http.Server[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => {
    server.close(() => resolve());
  })));
});

async function listen(app: express.Express): Promise<number> {
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as { port: number }).port;
}

function mockRequest(path: string): Request {
  return Object.assign(new EventEmitter(), {
    method: 'GET',
    path
  }) as unknown as Request;
}

function mockResponse(writableFinished = true): Response {
  return Object.assign(new EventEmitter(), {
    statusCode: 200,
    writableFinished,
    setHeader: vi.fn()
  }) as unknown as Response;
}

describe('HttpObservabilityService', () => {
  it('correlates requests and keeps secrets out of error metrics and structured logs', async () => {
    const service = new HttpObservabilityService();
    const app = express();
    app.use(service.middleware());
    app.use(express.json());
    app.post('/api/error', (req, res) => {
      res.status(500).json({ received: req.body });
    });
    const port = await listen(app);
    const querySecret = 'query-secret-must-not-be-logged';
    const bodySecret = 'body-secret-must-not-be-logged';

    const response = await fetch(
      `http://127.0.0.1:${port}/api/error?apiKey=${querySecret}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ apiSecret: bodySecret })
      }
    );
    expect(response.status).toBe(500);
    const requestId = response.headers.get('x-request-id');
    expect(requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);

    const snapshot = service.getSnapshot();
    expect(snapshot).toMatchObject({
      totalRequests: 1,
      completedRequests: 1,
      inFlightRequests: 0,
      serverErrorResponses: 1
    });
    expect(snapshot.responsesByStatusClass['5xx']).toBe(1);
    expect(snapshot.recentErrors).toHaveLength(1);
    expect(snapshot.recentErrors[0]).toMatchObject({
      requestId,
      method: 'POST',
      path: '/api/error',
      statusCode: 500,
      aborted: false
    });

    const httpLogs = getStructuredLogs().filter(log => log.component === 'HTTP' && log.meta?.requestId === requestId);
    expect(httpLogs).toHaveLength(1);
    const serialized = JSON.stringify({ snapshot, httpLogs });
    expect(serialized).not.toContain(querySecret);
    expect(serialized).not.toContain(bodySecret);
    expect(serialized).not.toContain('apiKey=');

    snapshot.responsesByStatusClass['5xx'] = 0;
    snapshot.recentErrors[0].path = '/mutated';
    expect(service.getSnapshot().responsesByStatusClass['5xx']).toBe(1);
    expect(service.getSnapshot().recentErrors[0].path).toBe('/api/error');
  });

  it('counts an aborted request once as status 499', () => {
    const service = new HttpObservabilityService();
    const req = mockRequest('/api/aborted');
    const res = mockResponse(false);
    const next: NextFunction = vi.fn();
    service.middleware()(req, res, next);

    expect(next).toHaveBeenCalledOnce();
    expect(service.getSnapshot().inFlightRequests).toBe(1);
    res.emit('close');
    res.emit('finish');

    const snapshot = service.getSnapshot();
    expect(snapshot).toMatchObject({
      totalRequests: 1,
      completedRequests: 0,
      abortedRequests: 1,
      inFlightRequests: 0,
      clientErrorResponses: 1,
      serverErrorResponses: 0
    });
    expect(snapshot.responsesByStatusClass['4xx']).toBe(1);
    expect(snapshot.recentErrors[0]).toMatchObject({
      path: '/api/aborted',
      statusCode: 499,
      aborted: true
    });
  });

  it('records slow requests without classifying them as server errors', () => {
    const service = new HttpObservabilityService();
    const hrtime = vi.spyOn(process.hrtime, 'bigint')
      .mockReturnValueOnce(0n)
      .mockReturnValueOnce(5_000_000_000n);
    const req = mockRequest('/api/slow');
    const res = mockResponse();
    service.middleware()(req, res, vi.fn());
    res.emit('finish');
    hrtime.mockRestore();

    const snapshot = service.getSnapshot();
    expect(snapshot.slowRequests).toBe(1);
    expect(snapshot.serverErrorResponses).toBe(0);
    expect(snapshot.maxDurationMs).toBe(5000);
    expect(snapshot.recentErrors).toEqual([]);
  });
});
