import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { logStructured } from '../utils/logger.ts';

const SLOW_REQUEST_MS = 5000;
const MAX_RECENT_ERRORS = 20;

export interface HttpObservedError {
  timestamp: number;
  requestId: string;
  method: string;
  path: string;
  statusCode: number;
  durationMs: number;
  aborted: boolean;
}

export interface HttpObservabilitySnapshot {
  startedAt: number;
  uptimeSec: number;
  totalRequests: number;
  inFlightRequests: number;
  completedRequests: number;
  abortedRequests: number;
  clientErrorResponses: number;
  serverErrorResponses: number;
  slowRequests: number;
  slowRequestThresholdMs: number;
  averageDurationMs: number;
  maxDurationMs: number;
  lastRequestAt: number | null;
  lastCompletedAt: number | null;
  responsesByStatusClass: Record<'1xx' | '2xx' | '3xx' | '4xx' | '5xx', number>;
  recentErrors: HttpObservedError[];
}

export class HttpObservabilityService {
  private startedAt = Date.now();
  private totalRequests = 0;
  private inFlightRequests = 0;
  private completedRequests = 0;
  private abortedRequests = 0;
  private clientErrorResponses = 0;
  private serverErrorResponses = 0;
  private slowRequests = 0;
  private totalDurationMs = 0;
  private maxDurationMs = 0;
  private lastRequestAt: number | null = null;
  private lastCompletedAt: number | null = null;
  private responsesByStatusClass = { '1xx': 0, '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0 };
  private recentErrors: HttpObservedError[] = [];

  public middleware() {
    return (req: Request, res: Response, next: NextFunction): void => {
      const requestId = randomUUID();
      (req as Request & { requestId?: string }).requestId = requestId;
      res.setHeader('X-Request-Id', requestId);

      const observed = req.path === '/health' || req.path === '/api' || req.path.startsWith('/api/');
      if (!observed) {
        next();
        return;
      }

      const startNs = process.hrtime.bigint();
      this.totalRequests++;
      this.inFlightRequests++;
      this.lastRequestAt = Date.now();
      let finalized = false;

      const finalize = (aborted: boolean): void => {
        if (finalized) return;
        finalized = true;
        const durationMs = Number(process.hrtime.bigint() - startNs) / 1e6;
        const statusCode = aborted ? 499 : res.statusCode;
        const completedAt = Date.now();
        this.inFlightRequests = Math.max(0, this.inFlightRequests - 1);
        if (aborted) this.abortedRequests++;
        else this.completedRequests++;
        this.totalDurationMs += durationMs;
        this.maxDurationMs = Math.max(this.maxDurationMs, durationMs);
        this.lastCompletedAt = completedAt;

        const statusClass = `${Math.floor(statusCode / 100)}xx` as keyof typeof this.responsesByStatusClass;
        if (this.responsesByStatusClass[statusClass] !== undefined) {
          this.responsesByStatusClass[statusClass]++;
        }
        if (statusCode >= 400 && statusCode < 500) this.clientErrorResponses++;
        if (statusCode >= 500) this.serverErrorResponses++;
        const slow = durationMs >= SLOW_REQUEST_MS;
        if (slow) this.slowRequests++;

        if (statusCode >= 500 || aborted) {
          this.recentErrors.push({
            timestamp: completedAt,
            requestId,
            method: req.method,
            path: req.path,
            statusCode,
            durationMs: Number(durationMs.toFixed(2)),
            aborted
          });
          if (this.recentErrors.length > MAX_RECENT_ERRORS) this.recentErrors.shift();
        }

        if (statusCode >= 500 || slow || aborted) {
          const meta = {
            requestId,
            method: req.method,
            path: req.path,
            statusCode,
            durationMs: Number(durationMs.toFixed(2)),
            aborted
          };
          if (statusCode >= 500 || aborted) {
            logStructured('error', 'HTTP', 'HTTP request failed', undefined, meta);
          } else {
            logStructured('warn', 'HTTP', 'Slow HTTP request', undefined, meta);
          }
        }
      };

      res.on('finish', () => finalize(false));
      res.on('close', () => finalize(!res.writableFinished));
      next();
    };
  }

  public getSnapshot(nowMs = Date.now()): HttpObservabilitySnapshot {
    const finalizedRequests = this.completedRequests + this.abortedRequests;
    return {
      startedAt: this.startedAt,
      uptimeSec: Math.max(0, Math.floor((nowMs - this.startedAt) / 1000)),
      totalRequests: this.totalRequests,
      inFlightRequests: this.inFlightRequests,
      completedRequests: this.completedRequests,
      abortedRequests: this.abortedRequests,
      clientErrorResponses: this.clientErrorResponses,
      serverErrorResponses: this.serverErrorResponses,
      slowRequests: this.slowRequests,
      slowRequestThresholdMs: SLOW_REQUEST_MS,
      averageDurationMs: finalizedRequests > 0
        ? Number((this.totalDurationMs / finalizedRequests).toFixed(2))
        : 0,
      maxDurationMs: Number(this.maxDurationMs.toFixed(2)),
      lastRequestAt: this.lastRequestAt,
      lastCompletedAt: this.lastCompletedAt,
      responsesByStatusClass: { ...this.responsesByStatusClass },
      recentErrors: this.recentErrors.map(error => ({ ...error }))
    };
  }
}

export const httpObservabilityService = new HttpObservabilityService();
