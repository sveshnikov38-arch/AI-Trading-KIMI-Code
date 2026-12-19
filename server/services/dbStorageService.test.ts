import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readLocalDB, writeLocalDB, getCachedDB, flushDB, requestDBSave, saveTradeToDB, saveKnowledgeToDB, deleteKnowledgeFromDB, saveBalanceToDB, type DbStorageContext } from './dbStorageService.ts';
import { AtomicStateStore } from '../atomicDbSaver.ts';
import { persistDecisionBundle } from './autoEntryCoordinator.ts';

describe('dbStorageService', () => {
  let mockAtomicStore: any;
  let mockContext: DbStorageContext;
  let cachedData: any = null;
  let virtualTrades: any[] = [];
  let aiKnowledgeBase: any[] = [];
  let prolivPeaks: any[] = [];
  let globalSettings: any = {};

  beforeEach(() => {
    cachedData = {
      settings: { main: { virtualBalance: 500 } },
      trades: [],
      knowledge: []
    };
    virtualTrades = [];
    aiKnowledgeBase = [];
    prolivPeaks = [];
    globalSettings = { virtualBalance: 500 };

    mockAtomicStore = {
      loadState: vi.fn(() => cachedData),
      saveState: vi.fn(async (data: any) => { cachedData = data; }),
      getRevision: vi.fn(() => 1)
    };

    mockContext = {
      getAtomicStore: () => mockAtomicStore,
      getCachedDBData: () => cachedData,
      setCachedDBData: (d: any) => { cachedData = d; },
      getDbWriteTimeout: () => null,
      setDbWriteTimeout: vi.fn(),
      getIsPostgresConfigured: () => false,
      getVirtualTrades: () => virtualTrades,
      getAiKnowledgeBase: () => aiKnowledgeBase,
      getProlivPeaks: () => prolivPeaks,
      getAgentExchangeLogs: () => [],
      getVirtualBalance: () => 650,
      getStartOfDayBalance: () => 500,
      getStartOfWeekBalance: () => 500,
      getLastWeekCheckTime: () => Date.now(),
      getGlobalSettings: () => globalSettings,
      getOwnerId: () => 'test_owner',
      getFirebaseDb: () => null,
      getIsFirebaseFirestoreDisabled: () => true,
      setIsFirebaseFirestoreDisabled: vi.fn(),
      getIsSyncingToFirebase: () => false,
      setIsSyncingToFirebase: vi.fn(),
      getSyncedTradesCache: () => new Map(),
      getSyncedKnowledgeCache: () => new Map(),
      getLastSyncedSettingsStr: () => '',
      setLastSyncedSettingsStr: vi.fn(),
      getLastSyncedReportsStr: () => '',
      setLastSyncedReportsStr: vi.fn(),
      getLastSyncedLogsStr: () => '',
      setLastSyncedLogsStr: vi.fn()
    };
  });

  it('reads local db via atomic store', () => {
    const data = readLocalDB(mockAtomicStore);
    expect(data).toBeDefined();
    expect(mockAtomicStore.loadState).toHaveBeenCalled();
  });

  it('gets cached db or initializes from local db', () => {
    const db = getCachedDB(mockContext);
    expect(db.settings.main.virtualBalance).toBe(500);
  });

  it('flushes DB immediately via atomic store', async () => {
    await flushDB(mockContext);
    expect(mockAtomicStore.saveState).toHaveBeenCalled();
  });

  it('saves new trade to DB and updates cache and memory state', async () => {
    const trade = {
      id: 'trade_123',
      symbol: 'BTCUSDT:weex',
      side: 'SHORT',
      amount: 50,
      entryPrice: 65000,
      status: 'OPEN',
      history: [{ type: 'OPEN', price: 65000, time: Date.now() }]
    };

    await saveTradeToDB(trade, true, mockContext);

    expect(cachedData.trades).toHaveLength(1);
    expect(cachedData.trades[0].id).toBe('trade_123');
    expect(mockAtomicStore.saveState).toHaveBeenCalled();
  });

  it('prevents overwriting closed trade with stale open state', async () => {
    cachedData.trades = [
      { id: 'trade_123', symbol: 'BTCUSDT', status: 'CLOSED', pnl: 20 }
    ];

    const staleTrade = {
      id: 'trade_123',
      symbol: 'BTCUSDT',
      status: 'OPEN'
    };

    await saveTradeToDB(staleTrade, false, mockContext);

    expect(cachedData.trades[0].status).toBe('CLOSED');
  });

  it('saves knowledge rule and synchronizes memory array', async () => {
    const rule = {
      id: 'rule_99',
      text: 'Тестовое правило',
      filterIndicator: 'rsi'
    };

    await saveKnowledgeToDB(rule, true, mockContext);

    expect(cachedData.knowledge).toHaveLength(1);
    expect(cachedData.knowledge[0].id).toBe('rule_99');
    expect(aiKnowledgeBase).toHaveLength(1);
  });

  it('deletes knowledge rule from memory and cached DB', async () => {
    aiKnowledgeBase = [{ id: 'rule_99', text: 'Удаляемое правило' }];
    cachedData.knowledge = [{ id: 'rule_99', text: 'Удаляемое правило' }];

    await deleteKnowledgeFromDB('rule_99', mockContext);

    expect(aiKnowledgeBase).toHaveLength(0);
    expect(cachedData.knowledge).toHaveLength(0);
  });

  it('saves balance updates to settings and flushes to disk', async () => {
    await saveBalanceToDB(mockContext);

    expect(cachedData.settings.main.virtualBalance).toBe(650);
    expect(globalSettings.virtualBalance).toBe(650);
    expect(mockAtomicStore.saveState).toHaveBeenCalled();
  });

  it('does not bypass credential stripping when balance persistence writes settings directly', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'balance-credentials-'));
    const previousCredentialsPath = process.env.LOCAL_CREDENTIALS_PATH;
    process.env.LOCAL_CREDENTIALS_PATH = path.join(tmpDir, '.env.local');
    const atomicWriteJson = vi.fn();
    mockContext.atomicWriteJson = atomicWriteJson;
    mockContext.getSettingsFilePath = () => path.join(tmpDir, 'settings.json');
    globalSettings = {
      virtualBalance: 500,
      exchangeApiConfig: {
        exchange: 'weex',
        apiKey: 'unit-balance-key',
        apiSecret: 'unit-balance-secret',
        password: 'unit-balance-passphrase',
        isEnabled: true
      },
      telegramBots: [{ id: 'bot-1', botToken: 'unit-balance-token', chatId: 'unit-balance-chat', isEnabled: true }]
    };

    try {
      await saveBalanceToDB(mockContext);

      expect(atomicWriteJson).toHaveBeenCalledTimes(1);
      const persisted = atomicWriteJson.mock.calls[0][1];
      expect(persisted.virtualBalance).toBe(650);
      expect(persisted.exchangeApiConfig.apiKey).toBe('');
      expect(persisted.exchangeApiConfig.apiSecret).toBe('');
      expect(persisted.exchangeApiConfig.password).toBe('');
      expect(persisted.telegramBots[0].botToken).toBe('');
      expect(persisted.telegramBots[0].chatId).toBe('');
      expect(globalSettings.exchangeApiConfig.apiSecret).toBe('unit-balance-secret');
      expect(globalSettings.telegramBots[0].botToken).toBe('unit-balance-token');
      expect(fs.existsSync(process.env.LOCAL_CREDENTIALS_PATH)).toBe(true);
    } finally {
      if (previousCredentialsPath === undefined) delete process.env.LOCAL_CREDENTIALS_PATH;
      else process.env.LOCAL_CREDENTIALS_PATH = previousCredentialsPath;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('E1: preserves disk decisionBundles (and paper logs) written after cache load when requestDBSave/flushDB saves stale cachedDB', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-e1-repro-'));
    try {
      const dbPath = path.join(tmpDir, 'database.json');
      const realStore = new AtomicStateStore(dbPath);
      await realStore.saveState({
        settings: { main: { virtualBalance: 1000 } },
        trades: [],
        knowledge: [],
        decisionBundles: [],
        paperLedger: [],
        paperIntentLog: [],
        paperCloseLog: []
      });

      // Simulate stale in-memory cache loaded before functional disk writes
      let staleCache: any = null;
      const realCtx: DbStorageContext = {
        ...mockContext,
        getAtomicStore: () => realStore,
        getCachedDBData: () => staleCache,
        setCachedDBData: (d: any) => { staleCache = d; }
      };

      const initialCached = getCachedDB(realCtx);
      expect(initialCached.decisionBundles).toHaveLength(0);

      // Functional disk write occurs independently of staleCache
      await persistDecisionBundle(realStore, {
        correlationId: 'corr_e1_repro_1',
        signalId: 'sig_e1_1',
        proposedTradeId: 'TR-E1-1',
        symbol: 'BTCUSDT:weex',
        verdict: 'APPROVE',
        timestamp: Date.now()
      });

      const afterBundleDisk = realStore.loadState<any>({});
      expect(afterBundleDisk.decisionBundles).toHaveLength(1);

      // Stale cachedDB gets a trade mutation and calls requestDBSave
      staleCache.trades.push({
        id: 'TR-E1-1',
        symbol: 'BTCUSDT:weex',
        side: 'SHORT',
        amount: 50,
        status: 'OPEN',
        openTime: Date.now()
      });

      await requestDBSave(realCtx);

      const finalDisk = realStore.loadState<any>({});
      expect(finalDisk.trades.some((t: any) => t.id === 'TR-E1-1')).toBe(true);
      expect(finalDisk.decisionBundles).toHaveLength(1);
      expect(finalDisk.decisionBundles[0].correlationId).toBe('corr_e1_repro_1');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('archives hard-cap overflow before deleting it and preserves all non-CLOSED states plus the virtual cache', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-retention-cap-'));
    try {
      const now = Date.now();
      cachedData.trades = [
        { id: 'OPEN', status: 'OPEN', closeTime: now - 90 * 86400000 },
        { id: 'OPEN_UNKNOWN', status: 'OPEN_UNKNOWN', closeTime: now - 90 * 86400000 },
        { id: 'PENDING_OPEN', status: 'PENDING_OPEN', closeTime: now - 90 * 86400000 },
        { id: 'REJECTED', status: 'REJECTED' },
        ...Array.from({ length: 601 }, (_, index) => ({
          id: `CLOSED-${index}`,
          status: 'CLOSED',
          closeTime: now - index * 1000
        }))
      ];
      const archivePath = path.join(tmpDir, 'archive.jsonl');
      mockContext.getTradeArchiveFilePath = () => archivePath;

      await requestDBSave(mockContext);

      expect(cachedData.trades).toHaveLength(600);
      expect(virtualTrades).toHaveLength(600);
      expect(cachedData.trades.slice(0, 4).map((t: any) => t.id)).toEqual([
        'OPEN', 'OPEN_UNKNOWN', 'PENDING_OPEN', 'REJECTED'
      ]);
      expect(cachedData.trades.filter((t: any) => t.status === 'CLOSED')).toHaveLength(596);
      const archived = fs.readFileSync(archivePath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      expect(archived.map((t: any) => t.id)).toEqual([
        'CLOSED-596', 'CLOSED-597', 'CLOSED-598', 'CLOSED-599', 'CLOSED-600'
      ]);
      expect(mockAtomicStore.saveState).toHaveBeenCalledTimes(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('leaves the original live array untouched and skips DB save when archive append fails', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-retention-fail-'));
    const appendSpy = vi.spyOn(fs.promises, 'appendFile').mockRejectedValue(new Error('archive unavailable'));
    try {
      const originalTrades = [
        { id: 'OLD-CLOSED', status: 'CLOSED', closeTime: Date.now() - 40 * 86400000 },
        { id: 'OPEN_UNKNOWN', status: 'OPEN_UNKNOWN' },
        { id: 'PENDING_OPEN', status: 'PENDING_OPEN' }
      ];
      cachedData.trades = originalTrades;
      virtualTrades = [...originalTrades];
      mockContext.getTradeArchiveFilePath = () => path.join(tmpDir, 'archive.jsonl');

      await expect(requestDBSave(mockContext)).rejects.toThrow('archive unavailable');

      expect(cachedData.trades).toBe(originalTrades);
      expect(cachedData.trades.map((t: any) => t.id)).toEqual(['OLD-CLOSED', 'OPEN_UNKNOWN', 'PENDING_OPEN']);
      expect(virtualTrades.map(t => t.id)).toEqual(['OLD-CLOSED', 'OPEN_UNKNOWN', 'PENDING_OPEN']);
      expect(mockAtomicStore.saveState).not.toHaveBeenCalled();
    } finally {
      appendSpy.mockRestore();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('E1: flushDB preserves disk-persisted paperLedger, paperIntentLog, paperCloseLog, and decisionBundles across stale cachedDB', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-e1-flush-'));
    try {
      const dbPath = path.join(tmpDir, 'database.json');
      const realStore = new AtomicStateStore(dbPath);
      await realStore.saveState({
        settings: { main: { virtualBalance: 1000 } },
        trades: [],
        knowledge: [],
        decisionBundles: [],
        paperLedger: [],
        paperIntentLog: [],
        paperCloseLog: []
      });

      let staleCache: any = null;
      const realCtx: DbStorageContext = {
        ...mockContext,
        getAtomicStore: () => realStore,
        getCachedDBData: () => staleCache,
        setCachedDBData: (d: any) => { staleCache = d; }
      };

      getCachedDB(realCtx);

      await realStore.saveState((state: any) => {
        state.decisionBundles = [{ correlationId: 'corr_flush_1', timestamp: Date.now() }];
        state.paperLedger = [{ type: 'RESERVE_OPEN', tradeId: 'TR-F-1', margin: 50, balanceBefore: 1000, balanceAfter: 950 }];
        state.paperIntentLog = [{ entryIntentId: 'intent_flush_1', tradeId: 'TR-F-1' }];
        state.paperCloseLog = [{ closeEventId: 'close_flush_1', tradeId: 'TR-F-1' }];
        return state;
      });

      await flushDB(realCtx);

      const finalDisk = realStore.loadState<any>({});
      expect(finalDisk.decisionBundles).toHaveLength(1);
      expect(finalDisk.paperLedger).toHaveLength(1);
      expect(finalDisk.paperIntentLog).toHaveLength(1);
      expect(finalDisk.paperCloseLog).toHaveLength(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
