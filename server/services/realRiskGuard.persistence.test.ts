import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RealRiskGuard } from './realRiskGuard.ts';

const originalEnv = {
  ENABLE_REAL_TRADING: process.env.ENABLE_REAL_TRADING,
  REAL_RISK_STATE_PATH: process.env.REAL_RISK_STATE_PATH,
  REAL_RISK_DURABLE_STORAGE_CONFIRMED: process.env.REAL_RISK_DURABLE_STORAGE_CONFIRMED
};

afterEach(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  vi.restoreAllMocks();
});

function riskSettings() {
  return {
    realRiskGuardEnabled: true,
    realStartingDepositUsd: 150,
    realMaxDrawdownPct: 3,
    realPerTradeRiskPct: 0.75
  };
}

describe('RealRiskGuard durable persistence fail-closed behavior', () => {
  it('blocks entries after a write failure, reports health, and recovers only after a confirmed write', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rrg-persistence-'));
    try {
      let failWrites = true;
      const guard = new RealRiskGuard({
        stateFilePath: path.join(dir, 'risk.json'),
        getSettings: riskSettings,
        persistenceWriter: () => {
          if (failWrites) throw new Error('durable storage unavailable');
        }
      });
      const now = Date.now();
      const update = guard.updateEquity(150, now);

      expect(update.tripped).toBe(true);
      expect(update.persistenceHealthy).toBe(false);
      expect(guard.canOpenRealEntry(now)).toEqual({ allowed: false, reason: 'real_guard_persistence_failed' });
      expect(guard.getHealthSnapshot([], now).persistence).toMatchObject({
        status: 'DEGRADED',
        durable: false,
        lastPersistError: 'durable storage unavailable'
      });

      failWrites = false;
      const recovered = guard.updateEquity(150, now + 1000);
      expect(recovered.tripped).toBe(false);
      expect(recovered.persistenceHealthy).toBe(true);
      expect(guard.canOpenRealEntry(now + 1000)).toEqual({ allowed: true });
      expect(guard.getHealthSnapshot([], now + 1000).persistence.status).toBe('HEALTHY');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not report a successful rearm and restores the locked in-memory state when persistence fails', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rrg-rearm-fail-'));
    try {
      let failWrites = false;
      const guard = new RealRiskGuard({
        stateFilePath: path.join(dir, 'risk.json'),
        getSettings: riskSettings,
        persistenceWriter: () => {
          if (failWrites) throw new Error('read-only mount');
        }
      });
      const now = Date.now();
      guard.updateEquity(150, now);
      guard.updateEquity(145.4, now + 1000);
      expect(guard.getState().locked).toBe(true);

      failWrites = true;
      const result = guard.rearm('REARM', now + 2000);
      expect(result.ok).toBe(false);
      expect(result.error).toBe('real_guard_persistence_failed');
      expect(result.state.locked).toBe(true);
      expect(result.state.hwm).toBe(150);
      expect(result.state.rearmCount).toBe(0);
      expect(guard.canOpenRealEntry(now + 2000)).toEqual({ allowed: false, reason: 'real_guard_locked' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('requires explicit confirmed external durable storage only when REAL trading is enabled', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rrg-external-required-'));
    try {
      delete process.env.REAL_RISK_DURABLE_STORAGE_CONFIRMED;
      process.env.ENABLE_REAL_TRADING = 'true';
      process.env.REAL_RISK_STATE_PATH = path.join(dir, 'mounted-risk.json');
      const guard = new RealRiskGuard({ getSettings: riskSettings });
      const now = Date.now();
      const update = guard.updateEquity(150, now);

      expect(update.persistenceHealthy).toBe(false);
      expect(update.tripped).toBe(true);
      expect(guard.canOpenRealEntry(now)).toEqual({
        allowed: false,
        reason: 'real_guard_external_durable_storage_required'
      });
      expect(guard.getHealthSnapshot([], now).persistence).toMatchObject({
        status: 'HEALTHY',
        durable: false,
        explicitStatePathConfigured: true,
        externalDurableStorageRequired: true,
        externalDurableStorageConfigured: false
      });

      process.env.REAL_RISK_DURABLE_STORAGE_CONFIRMED = '1';
      expect(guard.canOpenRealEntry(now)).toEqual({ allowed: true });
      expect(guard.getHealthSnapshot([], now).persistence.durable).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('marks corrupt restored state as degraded instead of silently accepting an in-memory fallback', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rrg-corrupt-'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const statePath = path.join(dir, 'risk.json');
      fs.writeFileSync(statePath, '{broken json', 'utf8');
      const guard = new RealRiskGuard({ stateFilePath: statePath, getSettings: riskSettings });
      expect(guard.getHealthSnapshot().persistence.status).toBe('DEGRADED');
      expect(guard.canOpenRealEntry()).toEqual({ allowed: false, reason: 'real_guard_persistence_failed' });
      expect(warn).toHaveBeenCalled();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
