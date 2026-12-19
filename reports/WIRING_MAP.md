# Карта связей и аудита модулей AI-Trading (`WIRING_MAP.md`, M1 + M0.6 + M0.7)

Дата актуализации: 2026-12-01  
Источник: фактический аудит кода (`server.ts`, все 72 нетестовых модуля `server/services/*.ts`, `server/routes/*`, `server/workers/*`, `settings.json`).

---

## 1. Исправление фактических ошибок предыдущей редакции `WIRING_MAP.md` (P3)

1. **Маршрут сброса блокировки RealRiskGuard:** фактический путь в коде — `POST /api/system/real-risk/rearm` (`server/routes/systemRoutes.ts:731`), а **не** `/api/real-risk/rearm`.
2. **Реальные потребители `isFallback` от ИИ-шлюза:** `isFallback` проверяется в 8 точках:
   - `server/services/autoPilotEngine.ts:338`
   - `server/services/expertAdvisorService.ts:615`
   - `server/services/retrospectiveEngine.ts:139,142`
   - `server/services/quantRiskEngine.ts:568,632`
   - `server/services/aiOptimizationWorker.ts:98,398,715`
   - `server/routes/aiRoutes.ts:257,327,487`
   - `server/routes/knowledgeRoutes.ts:134,316`
   - `server/routes/settingsRoutes.ts:612`
   Модули `marketSignalScanner.ts` и `agentEngine.ts` не вызывают ИИ напрямую и не потребляют `isFallback`.
3. **Сканер `marketSignalScanner.ts` полностью детерминированный:** функция `executeUpdateSignalsCache()` (`server/services/marketSignalScanner.ts:420-865`) содержит **0** вызовов Gemini/ИИ и не зависит от ИИ-квоты (раннее утверждение «сканер работает без AI-рескрининга при квоте» было некорректным по отношению к `marketSignalScanner.ts` — квота ИИ влияет на `expertAdvisorService.ts`, `retrospectiveEngine.ts`, `aiOptimizationWorker.ts` и ручной анализ `aiRoutes.ts`).

---

## 2. Сводка аудита всех 72 модулей `server/services/*.ts` (без `*.test.ts`)

| Категория | Кол-во | Список модулей / пояснение |
| :--- | :---: | :--- |
| **Всего модулей `server/services/*.ts`** | **72** | Исключены только `*.test.ts` (мёртвый `exchangeConnector.ts` удалён в Раунде 16) |
| **`active`** (интегрированы и выполняют штатную роль) | **63** | Из них **40** модулей непосредственно участвуют или могут участвовать в конвейере торговых данных/сигналов/входа/риска/выходов, **23** — инфраструктурные, API-роуты, персистентность, телеметрия, отчёты, уведомления и ИИ-обслуживание. |
| **`shadow`** (вызываются, но при текущем `settings.json` **не меняют** торговые решения) | **5** | `learningCellService.ts` (`aggregatedLearningMode` не задан -> `'SHADOW'`), `persistenceProbe.ts` (диагностические пробы в `data/`), `quantFeaturesV2.ts` (только диагностика + обучение `quantModelV2`), `quantModelV2.ts` (пишет лишь `entryDiagnostics.quantPV2`), `signalPerformanceAnalyticsService.ts` (rolling WR veto работает только в `tradingMode === 'real'` и вне auto-learning; в виртуальном режиме `tradingMode: "virtual"` используется лишь в отчётах/API). |
| **`dead`** (0 вызовов в runtime или только неиспользуемый импорт) | **4** | `knowledgeService.ts`, `paperCapitalStore.ts`, `patternScannerService.ts` (`server.ts:44` импортирует, но не вызывает), `tradeIntentResolver.ts`. (`exchangeConnector.ts` удалён в Раунде 16.) |
| **Реально меняют торговые решения при текущем `settings.json` (`tradingMode: "virtual"`)** | **26** | Конвейер: сборщики цен/свечей (`exchangeWsManager`, `marketDataHubService`, `marketDataCollectorService`, `directExchangeFetchers`, `tickerSyncService`, `activeExchange`) -> сканер/режим/консенсус (`marketSignalScanner`, `marketRegimeService`, `decisionTraceService`, `signalEngine`) -> фильтры/риск/размер (`entryGate`, `heartbeatService`, `quantRiskEngine`, `sessionTradingService`, `strategyEngine`, `autopilotIntentFactory`, `agentEngine`, `autoPilotEngine`, `autoPilotEngineService`, `productionAutoEntryHandlers`, `autoEntryCoordinator`, `autoEntryService`, `oteEntryCalculator`, `oteVirtualQueue`, `paperTradeTransaction`) -> сопровождение/выход/гепы (`tradeManagerService`, `virtualTradeEngine`, `structuralExitLevels`, `exitPolicy`, `costModel`, `gapCandleFetcher`, `gapReplay`, `gapReplayRuntime`, `expertAdvisorService`, `aiGatewayService`, `aiOrchestrator`, `tradeMetrics`, `tradeSchema` — всего **26** ключевых торговых/риск/выходных + **11** поддерживающих/контрактных модулей, при этом `realRiskGuard.ts`, `realTradeEngine.ts`, `exchangeExecutionService.ts` защитно блокируют/обслуживают только реальный контур). |

---

## 3. Полная таблица всех 72 модулей `server/services/*.ts`

| # | Модуль | Вход | Выход | Влияние на решения | Гейт-флаг / условие | Статус | Фактический потребитель (`file:line`) |
| :---: | :--- | :--- | :--- | :--- | :--- | :---: | :--- |
| 1 | `activeExchange.ts` | `globalSettings` | `'weex'` | Выбор биржи для тикеров/ордеров | — (всегда `'weex'`) | `active` | `server/services/virtualTradeEngine.ts:16`, `server/services/settingsManager.ts:7`, `server/routes/realTradeRoutes.ts:4` |
| 2 | `agentEngine.ts` | Сигнал, тренды, KB-поправки | `AgentDecisionEnvelope`, `evaluateCommitteeConsensus` | Одобрение/отказ комитета агентов | `isCommitteeConsensusCheckEnabled` (`settings.json`: `true`) | `active` | `server.ts:31`, `server/services/autoPilotEngine.ts:7`, `server/services/autoEntryCoordinator.ts:2` |
| 3 | `aiGatewayService.ts` | Промты, приоритет 1..3, ENV-ключи | Ответ LLM или `{ isFallback: true }` | Маршрутизация к ИИ / cooldown 10м при `429` | `aiDailyBudgetEnabled` (`false`), `GEMINI_API_KEY` | `active` | `server.ts:78`, `server/services/aiOrchestrator.ts:24`, `server/routes/systemRoutes.ts:16` |
| 4 | `aiOrchestrator.ts` | Инициализация `aiGatewayService` | Экспорт синглтона шлюза | Связующий фасад ИИ-шлюза | — | `active` | `server.ts:78`, `server/routes/systemRoutes.ts:16` |
| 5 | `autoEntryCoordinator.ts` | `strategyEngine` intent + фильтры | `DecisionBundle`, запуск `autoEntryService` | Координация канонического авто-входа | `isAutopilotEnabled` (`true`) | `active` | `server/services/productionAutoEntryHandlers.ts:16` |
| 6 | `autoEntryService.ts` | Намерение, цены, SL/TP/stages, риск | Созданная сделка (`exitLogicVersion: 2`) или отказ | Открывает виртуальные и реальные сделки, ставит SL/TP | `tradingMode`, `realRiskGuard` | `active` | `server.ts:37`, `server/services/autoPilotEngine.ts:9`, `server/services/autoEntryCoordinator.ts:3` |
| 7 | `autoPilotEngine.ts` | `CACHE.signals`, `GLOBAL_TRUE_OHLCV`, settings, trades | Фильтрация кандидатов, OTE-очередь или вход | Основной конвейер автопилота (virtual + real) | `isAutopilotEnabled` (`true`), множество фильтров | `active` | `server.ts:63,83`, `server/services/autoPilotEngineService.ts:18` |
| 8 | `autoPilotEngineService.ts` | Зависимости `server.ts` | Обёртка запуска `runAutopilotAndVirtualTradeEntry` | Планировщик шага автопилота | `isAutopilotEnabled` | `active` | `server.ts:63` |
| 9 | `autopilotIntentFactory.ts` | Снимки сканера и настроек | `AutopilotIntentResult`, `safeRejections` | Нормализует вход автопилота до `strategyEngine` | `allowedTradingDirections` | `active` | `server.ts:36`, `server/services/autoPilotEngine.ts:8` |
| 10 | `backgroundScheduler.ts` | Контекст интервалов, `globalSettings` | Запуск тиков (`OHLCV`, `signals`, `manage`, `autopilot`, `expert`, `cleanup`) | Диспетчеризация всех фоновых циклов | — | `active` | `server.ts:70` |
| 11 | `buildInfo.ts` | Хеш исходников + `TRADING_SETTINGS_WHITELIST` | `buildId`, `settingsHash` | Телеметрия версии сборки (не меняет решения) | — | `active` | `server/routes/telemetryRoutes.ts:3`, `server/services/dbStorageService.ts:6`, `server/services/entryGate.ts:2` |
| 12 | `costModel.ts` | `globalSettings`, `volume24h` | `CostModel` (`0.16%` base + tier slippage, taker `0.20%`) | Учитывается в чистом PnL закрытия, TP floor, Evidence Gate | `slippageTierModelEnabled` (`true`) | `active` | `server/quant.ts:104`, `server/services/exitPolicy.ts:2`, `server/services/virtualTradeEngine.ts:3` |
| 13 | `databasePersistenceManager.ts` | Контекст `dbStorage` + `dbStartupSync` | Координация `saveTrade`, `saveBalance`, `saveSettings` | Сохранение состояния на диск | — | `active` | `server.ts:64` |
| 14 | `dbStartupSync.ts` | `database.json`, `trades-archive.jsonl` | Гидратация RAM при старте, диагностика файлов | Инициализация БД и авторемонт структуры при старте | — | `active` | `server.ts:75`, `server/services/databasePersistenceManager.ts:3` |
| 15 | `dbStorageService.ts` | Объекты БД, `dirty`-флаги | Атомарная запись `database.json`, бэкапы, партиционирование в архив | Хранилище (само по себе не меняет решения входа) | `evidenceUsesArchive` (`false`) | `active` | `server.ts:74`, `server/services/databasePersistenceManager.ts:2` |
| 16 | `decisionTraceService.ts` | Сигнальные факторы сканера | `decisionTrace` (`consensusScore`, `passedConsensus`, `factors`) | При `isCommitteeConsensusCheckEnabled: true` блокирует ~33% входов | `isCommitteeConsensusCheckEnabled` (`true`) | `active` | `server/services/marketSignalScanner.ts:3` |
| 17 | `directExchangeFetchers.ts` | HTTP API WEEX tickers | Массив/карта тикеров WEEX | Питает `tickerSyncService` ценами и 24h объёмами | — | `active` | `server.ts:16`, `server/services/tickerSyncService.ts:1` |
| 18 | `directionalMemoryAnalyticsService.ts` | Закрытые сделки | Статистика LONG/SHORT и агентов для UI/API | Только аналитика в роутах (не меняет сделки) | — | `active` | `server/routes/paperTradeRoutes.ts:3`, `server/routes/systemRoutes.ts:4` |
| 19 | `entryGate.ts` | `GLOBAL_TRUE_OHLCV.BTCUSDT`, тикеры, `startTime` | `isEntryPaused()`, возраст данных BTC/тикеров | Ставит на паузу новые авто- и реальные входы при stale > 300с | `staleDataPauseSec` (`300`), `entryPauseAfterStartSec` (`120`) | `active` | `server/services/autoPilotEngine.ts:18`, `server/services/virtualTradeEngine.ts:12`, `server/routes/realTradeRoutes.ts:5` |
| 20 | `eventStreamHub.ts` | События сигналов, сделок, логов | SSE broadcast подключённым клиентам | Только стриминг UI | — | `active` | `server.ts:66,254,271` |
| 21 | `evidenceGate.ts` | Массив сделок, `settings` | `passed`, `cleanTradesCount`, `ci95`, `maxDrawdownPct` | Жёстко блокирует открытие **реальных** сделок пока N < 150 / CI.lo <= 0 | `realTradingEvidenceGateEnabled` (`true`), `evidenceGateOverride` (`false`), `evidenceRequiredExitLogicVersion` (`2`) | `active` | `server/services/autoPilotEngine.ts:23`, `server/routes/realTradeRoutes.ts:6`, `server/routes/paperTradeRoutes.ts:7` |
| 22 | `evidenceReport.ts` | `DB` + опц. архив | Разбивка когорт по `costModelVersion`, `exitLogicVersion`, ячейкам | Только отчёт для `/api/evidence-report` и самообучения | `evidenceUsesArchive` (`false`), `evidenceRequiredExitLogicVersion` (`2`) | `active` | `server.ts:87`, `server/routes/systemRoutes.ts:9` |
| 23 | `exchangeExecutionService.ts` | Ордера из `server` / роутов | Вызовы `realTradeEngine` | Исполняет/закрывает реальные ордера | `ENABLE_REAL_TRADING` (ENV) | `active` | `server.ts:65` |
| 24 | `exchangeWsManager.ts` | WEEX Public WS stream | `wsTickers`, `lastWebSocketActivity` | Питает realtime-цены для watchdog SL/TP | — | `active` | `server.ts:67`, `server/services/marketDataHubService.ts:3` |
| 25 | `exitPolicy.ts` | `ExitTradeSnapshot`, цена, `ExitPolicySettings` | `HOLD` / `MOVE_STOP` / `PARTIAL_CLOSE` / `FULL_CLOSE` / `EMERGENCY_FULL_CLOSE` | Единственный канонический источник решений выхода | `EXIT_LOGIC_VERSION = 2` | `active` | `server/services/virtualTradeEngine.ts:1`, `server/services/gapReplay.ts:1`, `server/services/autoEntryService.ts:6` |
| 26 | `expertAdvisorService.ts` | Открытые сделки + рынок + ИИ-шлюз | `HOLD`/DCA/PartialClose (или `[Квант-Режим]` без ИИ) | Управляет активными позициями (DCA на реальных идёт через `RealRiskGuard`) | `isAiExpertTraderEnabled` | `active` | `server.ts:82`, `server/services/autoPilotEngineService.ts:2` |
| 27 | `funnelCounters.ts` | События `incFunnel(stage, reason)` | Почасовые счётчики `data/funnel.json` | Только телеметрия воронки отсевов | — | `active` | `server/services/autoPilotEngine.ts:17`, `server/routes/telemetryRoutes.ts:5` |
| 28 | `gapCandleFetcher.ts` | Символ, `[fromTs, toTs]` | Свечи `1m`/`5m`/`15m` для реплея гепов | Питает исторические свечи в `gapReplayRuntime` | — | `active` | `server/services/gapReplayRuntime.ts:1`, `server/services/virtualTradeEngine.ts:13` |
| 29 | `gapReplay.ts` | Сделка + свечи гепа + `exitPolicy` | Итог реплея (`DONE` / `PARTIAL_CLOSE` / `FULL_CLOSE`) | Закрывает виртуальные сделки, попавшие в SL/TP во время простоя | `gapReplayEnabled` (`!== false`) | `active` | `server/services/gapReplayRuntime.ts:2`, `server/services/virtualTradeEngine.ts:9` |
| 30 | `gapReplayRuntime.ts` | Открытые вирт. сделки с `gapReplayStatus='PENDING'` | Неблокирующая машина состояний (`WAIT`/`READY`/`FALLBACK_LIVE`) | Ограничивает реплей таймаутом 120с / 3 попытками | `gapReplayEnabled` (`!== false`) | `active` | `server/services/virtualTradeEngine.ts:9` |
| 31 | `heartbeatService.ts` | Тики heartbeat + `buildId` | `data/heartbeat.json`, `data/downtime-log.json`, `gapAffected` | Маркирует сделки при простоях > threshold (`gapAffected=true`) | — | `active` | `server.ts:60`, `server/services/virtualTradeEngine.ts:11`, `server/services/tradeManagerService.ts:5` |
| 32 | `knowledgeService.ts` | — | `createKnowledgeRule`, `rebalance`, `smartAudit` | **Нет влияния** | — | **`dead`** | **NONE** (0 импортов в `server.ts` и `server/`; БЗ работает через `quantRiskEngine.ts`) |
| 33 | `learningCellService.ts` | `pattern|side|regime` + кэш ячеек | `getCellVerdict()` (`ALLOW`/`PENALIZE`/`BOOST`/`BLOCK`) | При `SHADOW` пишет только `funnelCounters` и `entryDiagnostics` | `aggregatedLearningMode` (не задан -> `'SHADOW'`) | **`shadow`** | `server.ts:88`, `server/services/autoPilotEngine.ts:19`, `server/services/virtualTradeEngine.ts:14` |
| 34 | `learningCells.ts` | Сделки | `isCleanLearningTrade()`, `bootstrapExpectancyCI95()`, ячейки `pattern|side|regime` | Фильтр чистоты выборки для `evidenceGate` и `evidenceReport` | — | `active` | `server/services/evidenceGate.ts:1`, `server/services/evidenceReport.ts:10`, `server/services/learningCellService.ts:12` |
| 35 | `loopGuard.ts` | Имя цикла, таймаут, функция | Защита от перекрытий и принудительный сброс зависания | Защита фоновых петель от зависания | — | `active` | `server.ts:59` |
| 36 | `marketDataCollectorService.ts` | WEEX REST OHLCV + стакан | `GLOBAL_TRUE_OHLCV`, `GLOBAL_ATR`, `GLOBAL_ADX`, `orderBookImbalance`, `regimeUpdatedAt` | Источник всех индикаторов сканера, пивотов SL/TP и свежести BTC | `btcFreshnessFastLoopEnabled` (`true` в `settings.json`) | `active` | `server.ts:69` |
| 37 | `marketDataHubService.ts` | Настройки биржи | Инициализация/пулинг `ccxt.weex`, старт WS | Поставка биржевых данных (WEEX-only) | — | `active` | `server.ts:68`, `server/services/marketDataCollectorService.ts:3`, `server/services/gapCandleFetcher.ts:1` |
| 38 | `marketRegimeService.ts` | BTC 1h/15m изменения + EMA200 | `TREND_UP` / `TREND_DOWN` / `FLAT` / `HIGH_VOLATILITY` | Блокирует контртрендовые сигналы в сканере/автопилоте | `regimeUsesRealBtcCandles` (`true` в `settings.json`) | `active` | `server/services/marketSignalScanner.ts:2` |
| 39 | `marketSignalScanner.ts` | Тикеры + `GLOBAL_TRUE_OHLCV` + `disabledPatterns` | `CACHE.signals`, `evaluateScannerPatternPure()` (16 паттернов) | Детерминированный отбор сигналов и расчёт `aiScore` | `disabledPatterns` (`[]`), `regimeUsesRealBtcCandles` | `active` | `server.ts:72`, `server/services/autoPilotEngine.ts:13`, `server/routes/systemRoutes.ts:17` |
| 40 | `oteEntryCalculator.ts` | Цена, направление, пивоты 5m | Лимитная зона входа OTE `[zoneLow, zoneHigh]` | Заменяет рыночный вход на ожидание отката | `isOteEntryEnabled` (`true` в `settings.json`) | `active` | `server/services/autoPilotEngine.ts:11`, `server/services/oteVirtualQueue.ts:1`, `server/services/realTradeEngine.ts:3` |
| 41 | `oteVirtualQueue.ts` | Кандидаты OTE в памяти + текущие цены | Заполненные/просроченные заявки | Откладывает виртуальный вход до касания зоны | `isOteEntryEnabled` (`true`) | `active` | `server/services/autoPilotEngine.ts:12`, `server/services/virtualTradeEngine.ts:7` |
| 42 | `paperCapitalStore.ts` | — | `executePaperCapitalTransaction` | **Нет влияния** | — | **`dead`** | **NONE** (0 импортов; заменён на `paperTradeTransaction.ts`) |
| 43 | `paperTradeTransaction.ts` | БД, сумма маржи, PnL | Атомарное резервирование/возврат маржи и `paperLedger` | Учёт виртуального баланса на открытии/закрытии | — | `active` | `server.ts:38`, `server/services/autoPilotEngine.ts:5`, `server/services/autoEntryCoordinator.ts:5` |
| 44 | `patternScannerService.ts` | Свечи | 5 индикаторов + `serviceDetectTradingPatterns` | **Нет влияния**: `server.ts:44` только импортирует 4 из 5, не вызывая их ни разу; `detectTradingPatterns` не импортируется | — | **`dead`** | `server.ts:44` (мертвый импорт без единого вызова) |
| 45 | `persistenceProbe.ts` | Таймер/состояние старта | Файлы `data/_persistence_probe*.json` | Диагностика сохранности диска между рестартами (на торговлю не влияет) | — | **`shadow`** | `server.ts:89` |
| 46 | `productionAutoEntryHandlers.ts` | Контекст входа автопилота/воркера | Адаптер вызова `autoEntryCoordinator` | Проводка входов virtual/real | `isAutopilotEnabled` | `active` | `server.ts:35`, `server/services/autoPilotEngineService.ts:3` |
| 47 | `quantFeaturesV2.ts` | Индикаторы OHLCV, стакан, side | 11 side-aware признаков `featuresV2` | Питает `entryDiagnostics.featuresV2` и обучение `quantModelV2` | — | **`shadow`** | `server/services/autoPilotEngine.ts:20`, `server/services/quantModelV2.ts:5` |
| 48 | `quantModelTrainer.ts` | Закрытые сделки | Логистические веса V1 (`modelWeights`) | Авто-обучение V1 для корректировки `aiScore` | `requireModelMaturity` (`true` пока < 100 чистых сэмплов) | `active` | `server.ts:76`, `server/services/retrospectiveEngine.ts:1` |
| 49 | `quantModelV2.ts` | `featuresV2`, закрытые сделки (>=200) | `predictProbabilityV2`, метрики AUC/Brier | Записывает только `entryDiagnostics.quantPV2` (`autoPilotEngine.ts:1124`) | — (всегда shadow) | **`shadow`** | `server/services/autoPilotEngine.ts:21`, `server/services/virtualTradeEngine.ts:15`, `server/routes/telemetryRoutes.ts:9` |
| 50 | `quantRiskEngine.ts` | Индикаторы + База знаний + `modelWeights` | `kbEval` (`kb_block`, штраф/бонус), `quantP` | Блокирует входы через правила БЗ и `quant_guard (<0.32)` | `kbDedupeCap` (`true`), `modelSideAwareFeatures` (`true`), `requireModelMaturity` (`true`) | `active` | `server.ts:73`, `server/services/autoPilotEngine.ts:16`, `server/services/dbStartupSync.ts:9` |
| 51 | `realRiskGuard.ts` | `equityUsd`, открытые реальные сделки, `minNotionalUsd` | `canOpenRealEntry`, `sizeAndApproveRealTrade`, `data/real_risk_state.json` | Жёсткий риск-контур реального счёта (0.75%/сделка, 3% HWM DD, 90с stale) | `realRiskGuardEnabled` (`true` в `settings.json`; применяется только на real ветке) | `active` | `server.ts:90,95`, `server/services/autoPilotEngine.ts:27`, `server/services/expertAdvisorService.ts:8`, `server/services/virtualTradeEngine.ts:18` |
| 52 | `realTradeEngine.ts` | Символ, side, размер, `maxNotionalUsd`, SL/TP | Выполнение ордеров WEEX API V3 + постановка SL/TP | Преордерный аборт при мин. нотионале > `maxNotionalUsd`; постановка ордеров | `ENABLE_REAL_TRADING` (ENV) | `active` | `server.ts:43`, `server/services/exchangeExecutionService.ts:2` |
| 53 | `retrospectiveEngine.ts` | История закрытых сделок + ИИ-шлюз | Разбор сделок, автодобавление правил в БЗ | Косвенно меняет БЗ (входит `isFallback` стоп при отсутствии ИИ) | — | `active` | `server.ts:84` |
| 54 | `selfLearningGuard.ts` | Поправки ИИ-оптимизатора к инструкциям/БЗ/settings | Лимиты длины (600 симв.), cooldown 24ч, `KB_MIN_RETENTION_RATIO` | Ограничивает самообучение от порчи правил и настроек | — | `active` | `server/services/settingsManager.ts:15`, `server/services/evidenceReport.ts:13`, `server/workers/aiOptimizationWorker.ts:7` |
| 55 | `sessionTradingService.ts` | `nowUtc`, `globalSettings`, `side` | `evaluateSessionFilter` (допуск/штраф по часам UTC) | При текущих настройках разрешены все 5 сессий -> 0 блокировок | `isSessionFilterEnabled` (`true`), `allowedSessions` | `active` | `server/services/autoPilotEngine.ts:22`, `server/routes/systemRoutes.ts:6` |
| 56 | `settingsManager.ts` | `settings.json`, бэкапы | `GlobalSettings` и дефолты | Источник конфигурации и дефолтов | — | `active` | `server.ts:58` |
| 57 | `signalEngine.ts` | Свечи, статистика паттернов | `analyzeShortScalpPatterns`, `analyzeLongScalpPatterns`, `isPatternBlacklisted` | Расчёт паттернов и блэклист паттернов | — | `active` | `server/services/marketSignalScanner.ts:4`, `server/services/autoPilotEngine.ts:14`, `server/services/virtualTradeEngine.ts:8` |
| 58 | `signalPerformanceAnalyticsService.ts` | Закрытые сделки, `matchedPattern` | `generatePerformanceReport`, `evaluatePatternRollingPerformance` | Блокирует паттерны по rolling WR < 45% **только** при `tradingMode === 'real'` и не-autolearning (`autoPilotEngine.ts:537`); при `tradingMode: "virtual"` — только аналитика/отчёты | `tradingMode === 'real'` (сейчас `'virtual'`) | **`shadow`** | `server/services/autoPilotEngine.ts:15`, `server/services/evidenceReport.ts:12`, `server/routes/paperTradeRoutes.ts:4` |
| 59 | `stateSync.ts` | Входящие сообщения между главным потоком и воркером | `processIncomingStateMessage` | Синхронизация состояния воркеров | — | `active` | `server.ts:32`, `server/services/dbStorageService.ts:4` |
| 60 | `strategyEngine.ts` | Кандидат автопилота, ликвидность, `allowedTradingDirections` | `EntryDecision` (`APPROVE`/`REJECT`) | Финальная проверка ликвидности и направления перед открытием | `strictLiquidityGate` (`false`), `allowedTradingDirections` | `active` | `server.ts:30`, `server/services/autoEntryCoordinator.ts:1`, `server/services/productionAutoEntryHandlers.ts:2` |
| 61 | `structuralExitLevels.ts` | Пивоты 5m/1h, `ATR`, `leverage`, волатильность | `calculateStructuralStopLoss`, `calculateStructuralTpLadder`, `computeTp4FloorPct`, `buildSyncedTpStages` | Задаёт точные уровни SL и 4 ступеней TP | — (активен для всех автосделок) | `active` | `server/services/autoPilotEngine.ts:10`, `server/routes/paperTradeRoutes.ts:5`, `server/services/timeMachineService.ts:10` |
| 62 | `systemMetricsCollector.ts` | Node heap, Event Loop lag, latency | Метрики производительности системы для `/api/system/metrics` | Только мониторинг | — | `active` | `server.ts:86` |
| 63 | `telegramBotService.ts` | Команды бота Telegram | Управление/статус/отчёты в Telegram | Обработка команд владельца | `telegramBots` в `settings.json` | `active` | `server.ts:42` |
| 64 | `telegramService.ts` | События сделок/сигналов/ошибок SL | Отправка уведомлений в Telegram / Discord | Оповещения (вкл. `real_sl_placement_failed`) | `telegramBots` / `discordWebhooks` | `active` | `server.ts:41`, `server/services/telegramBotService.ts:2` |
| 65 | `tickerSyncService.ts` | REST тикеры WEEX + WS тикеры | Обновлённый `GLOBAL_CCXT_TICKERS` | Снабжает ценами сканер, входы и watchdog (WEEX-only) | — | `active` | `server.ts:71`, `server/services/marketDataHubService.ts:2` |
| 66 | `timeMachineService.ts` | Архив/сделки + сценарии + `exitPolicy` | Бэктест-отчёт альтернативных выходов | Оффлайн-аналитика в UI/API (на входы не влияет без флага применения) | `timeMachineApplyLearningsEnabled` (`undefined`/`false`) | `active` | `server/routes/timeMachineRoutes.ts:7` |
| 67 | `tradeArchive.ts` | `database.trades` + `data/trades-archive.jsonl` | Чтение/добавление архива, `mergeTradesWithArchive` | Дедупликация архивных сделок в отчётах / Evidence Gate при флаге | `evidenceUsesArchive` (`false`) | `active` | `server/services/autoPilotEngine.ts:24`, `server/services/dbStorageService.ts:5`, `server/services/evidenceReport.ts:15` |
| 68 | `tradeIntentResolver.ts` | — | `resolveTradeMarketMode`, `validateMarketSnapshot` | **Нет влияния** | — | **`dead`** | **NONE** (0 импортов в `server.ts` и `server/`) |
| 69 | `tradeManagerService.ts` | Таймер 1с + кэш баланса/позиций WEEX | Вызов `virtualTradeEngine.manageActiveTrades`, `fetchCachedRealBalance(..., force)` | Управляет жизненным циклом позиций и опрашивает реальный баланс для охраны | — | `active` | `server.ts:62` |
| 70 | `tradeMetrics.ts` | Массив сделок | `isOperationalTrade`, `calculateOperationalWinRate` | Отбор операционных сделок (без `MANUAL`/`FORCED_RESET`/`SEED`) | — | `active` | `server/services/strategyEngine.ts:1`, `server/services/learningCells.ts:1` |
| 71 | `tradeSchema.ts` | Сделка / причина закрытия | Типы `CloseReasonCode`, `DataOrigin`, `DecisionSource` | Общая схема аудита сделок | — | `active` | `server.ts:34`, `server/services/exitPolicy.ts:1`, `server/services/gapReplay.ts:2` |
| 72 | `virtualTradeEngine.ts` | Открытые сделки, тикеры, `exitPolicy`, `RealRiskGuard` | Исполнение выходов, ретрей SL/TP (20с), 60с опрос баланса, Grid DCA, закрытие через `costModel` | Управляет всеми активными сделками и охраной реального счёта | `gapReplayEnabled`, `stalePriceGuardMs` (`60000`) | `active` | `server.ts:77`, `server/services/tradeManagerService.ts:2`, `server/routes/systemRoutes.ts:7` |

---

## 4. Детальный фактический разбор ключевых подсистем (по промту P3 / M1)

### 4.1. Комитет агентов, `judgeDecision` и `confidenceP`
- **Два разных механизма под флагом `isCommitteeConsensusCheckEnabled` (`true` в `settings.json`, дефолт `false` в `settingsManager.ts:165`):**
  1. **Детерминированный консенсус (`autoPilotEngine.ts:566-575`):** проверяет `currentSig.decisionTrace.passedConsensus` и `consensusScore >= requiredScore` (строится без ИИ в `decisionTraceService.ts` внутри `marketSignalScanner.ts:681`). В воронке `funnel_24h` отсеивает ~`32–33%` кандидатов сканера.
  2. **Комитет реального контура (`autoPilotEngine.ts:1234-1283`):** читает `const verdict = currentSig.judgeDecision || ''` и `const p = currentSig.confidenceP || 0`, затем проверяет `(verdict === 'NEUTRAL' || isDirectionalMismatch) && p >= minThreshold (0.75)`.
- **Критическая находка по коду:** глобальный поиск `confidenceP` по всему `server/` даёт ровно **1** вхождение (`autoPilotEngine.ts:1236`). Поле `confidenceP` никогда не записывается ни в `marketSignalScanner.ts`, ни в синхронизаторе `GLOBAL_AI_COMMITTEE_CACHE` (`server.ts:345`, `scannerWorkerManager.ts:145`), который вообще не читается в `autoPilotEngine.ts`. Следовательно `p === 0 < 0.75`, и условие `isVetoTriggered` в `autoPilotEngine.ts:1239` **никогда не срабатывает** (декоративная ветка реального комитета).

### 4.2. `quantModelV2.ts`
- Функции: `calculateProbabilityV2IfAccepted()` вызывается в `autoPilotEngine.ts:1108` и сохраняет оценку только в диагностику сделки (`entryDiagnostics.quantPV2`, строка `1124`); `scheduleModelV2RetrainIfNeeded()` вызывается при закрытии сделок в `virtualTradeEngine.ts:1398` (требует `>= 200` валидных сделок для обучения) и отдаёт метрики в `/api/telemetry` (`telemetryRoutes.ts:222,236`).
- **Вердикт:** чистый **`shadow`** — на решение входа, размер позиции или выход не влияет ни под одним флагом.

### 4.3. База знаний (`knowledgeService.ts` vs `kb_block`)
- **`knowledgeService.ts` — `dead`:** 0 импортов в `server.ts` и `server/` (CRUD правил идёт через `knowledgeRoutes.ts` и `databasePersistenceManager.ts`).
- **Где реально работает `kb_block`:** правила Базы Знаний вычисляются функцией `evaluateKnowledgeBaseForSignal()` в `quantRiskEngine.ts:381` и вызываются в `autoPilotEngine.ts:375` (виртуальная/общая ветка -> метрики `kb_block` и `kb_penalty_reject` на строках `390, 400`) и `autoPilotEngine.ts:1329` (реальная ветка). То есть фильтрация `kb_block` полностью **`active`**.

### 4.4. `learningCells.ts` и `learningCellService.ts`
- `learningCells.ts` — **`active`**: содержит `isCleanLearningTrade()` и `bootstrapExpectancyCI95()`, используется `evidenceGate.ts:1` и `evidenceReport.ts:10`.
- `learningCellService.ts` — **`shadow`**: `aggregatedLearningMode` в живом `settings.json` отсутствует и по умолчанию равен `'SHADOW'` (`autoPilotEngine.ts:500`). При `SHADOW` вызывает `getCellVerdict()`, инкрементирует счётчики `cell|would_block` / `would_penalize` / `would_boost` и записывает результат в `entryDiagnostics.cellVerdict` (`autoPilotEngine.ts:1134`), не блокируя входы и не изменяя `finalAiScore`.

### 4.5. `signalPerformanceAnalyticsService.ts`
- **Функции:** отчёты `generatePerformanceReport()` (`paperTradeRoutes.ts:132`, `evidenceReport.ts:12`) и rolling WinRate veto `evaluatePatternRollingPerformance(trades, pattern, 20)`.
- **Фактическое применение:** в основном цикле `autoPilotEngine.ts:537` вызов защищён условием `if (!targetIsAutoLearning && globalSettings.tradingMode === 'real')` (для виртуальных/авто-обучения отключён согласно `AGENTS.md`). Повторный вызов в реальном блоке (`autoPilotEngine.ts:1322`) также достигается только при `tradingMode === 'real'`. Поскольку в `settings.json` сейчас `tradingMode: "virtual"`, при текущей конфигурации модуль в торговых решениях работает как **`shadow`** (активен только в отчётных эндпоинтах и готов для real-ветки).

### 4.6. `patternScannerService.ts` (`serviceDetectTradingPatterns`)
- **`server.ts:44`** импортирует 4 расчётные функции (`serviceCalculateRSI`, `serviceCalculateBollingerBands`, `serviceCalculateParabolicSAR`, `serviceCalculateVWAP`), но **ни одна из них нигде в `server.ts` не вызывается**.
- `detectTradingPatterns` (`patternScannerService.ts:239`) имеет **0** импортов и вызовов во всём проекте.
- **Вердикт:** модуль `patternScannerService.ts` полностью **`dead`** (все 16 реальных паттернов реализованы в `signalEngine.ts` и `marketSignalScanner.ts:evaluateScannerPatternPure`).

### 4.7. Рекомендации по декоративным (`dead` / `shadow`) модулям (без удаления и включения)
| Модуль | Текущий статус | Рекомендация (план после сбора данных) |
| :--- | :---: | :--- |
| `exchangeConnector.ts` | удалён | Удалён в Раунде 16 (WEEX-Only Cleanup; оставлен `marketDataHubService.ts` + `realTradeEngine.ts`). |
| `knowledgeService.ts` | `dead` | Кандидат на удаление после сверки отсутствия внешних скриптов (логика в `quantRiskEngine.ts` и `knowledgeRoutes.ts`). |
| `paperCapitalStore.ts` | `dead` | Кандидат на удаление (заменён на `paperTradeTransaction.ts`). |
| `patternScannerService.ts` | `dead` | Удалить мёртвый импорт в `server.ts:44` и архивировать модуль (активные паттерны в `marketSignalScanner.ts` / `signalEngine.ts`). |
| `tradeIntentResolver.ts` | `dead` | Кандидат на удаление (канонический резолвер реализован в `strategyEngine.ts` + `autoEntryService.ts`). |
| `learningCellService.ts` | `shadow` | Оставить в `'SHADOW'` до накопления `N >= 150` чистых сделок `exitLogicVersion = 2` и валидации ячейковых гипотез (`H2`/`H3`). |
| `quantModelV2.ts` / `quantFeaturesV2.ts` | `shadow` | Оставить в `shadow` до набора `>= 200` чистых `featuresVersion=2` сделок с проверкой OOS AUC/LogLoss. |
| `autoPilotEngine.ts:1235-1283` (`confidenceP`) | декоративная ветка | Либо пробрасывать `GLOBAL_AI_COMMITTEE_CACHE` (при наличии квоты), либо перенести реальный комитет на `decisionTrace.passedConsensus`, как в виртуальной ветке. |

---

## 5. Сравнение виртуальной и реальной веток исполнения (M0.7)

| Этап конвейера | Виртуальная ветка (`tradingMode: 'virtual'` / `isReal: false`) | Реальная ветка (`tradingMode: 'real'` / `isReal: true`) |
| :--- | :--- | :--- |
| **Разрешение среды / старт** | Не требует `ENABLE_REAL_TRADING`; работает при любом виртуальном балансе (auto-refill `< 25 USDT` -> `>= 500 USDT` в `autoPilotEngine.ts:865-872`). | Требует `ENABLE_REAL_TRADING=true`, `exchangeApiConfig.isEnabled`, `apiKey`. Ошибки и отсутствие ключей блокируют (HTTP 403/503). |
| **Свежесть данных (`entryGate`)** | Автопилот и OTE-заполнение проверяют `isEntryPaused()` (`staleDataPauseSec: 300`). | Автопилот и все ручные роуты `/api/real-trade/*` проверяют `isEntryPaused()`. |
| **Evidence Gate (`N >= 150`, `CI.lo > 0`)** | **Не применяется** к виртуальным входам (обучение идёт непрерывно). | Обязателен в автопилоте, `/api/real-trade/open` и `/api/paper-trade/open` (`isReal=true`), если не включён `evidenceGateOverride`. |
| **Блокировка просадки (`RealRiskGuard`)** | **Отключена**: просадка виртуального баланса не блокирует новые виртуальные сделки (`SUCCESS_CRITERIA.md` п.2). | Жёсткая защита: HWM и макс. просадка `3%` (`4.50 USDT` при 150 USDT) -> вечный lock (`data/real_risk_state.json`), manual `REARM`, stale equity > `90с` -> блок `real_guard_stale_equity`. |
| **Rolling WinRate паттерна (`<45%`)** | Отключён условием `!targetIsAutoLearning && tradingMode === 'real'` (`autoPilotEngine.ts:537`). | Включён (блокирует вход, если rolling WR паттерна за 20 сделок < 45% при достаточном N). |
| **Комитет консенсуса** | Детерминированный `decisionTrace.passedConsensus` (активно отсекает ~33% кандидатов). | То же + неработающая ветка `confidenceP` (`p` всегда `0` в `autoPilotEngine.ts:1236`). |
| **Размер позиции (sizing)** | % от виртуального баланса / агрессивности, с резервом в `paperTradeTransaction.ts`. | `sizeAndApproveRealTrade()`: кап риска на сделку `0.75%` equity, суммарный открытый риск + текущая просадка `<= 3%` HWM, без пола `20 USDT`, преордерный аборт при `exchangeMin > maxNotionalUsd`. |
| **Усреднение (DCA)** | `expertAdvisorService` + `virtualTradeEngine` без `RealRiskGuard`. | Все 3 пути DCA (`Grid`, `AI Expert`, `[Квант-Режим]` fallback) проходят через `canOpenRealEntry` + `sizeAndApproveRealTrade` с суммарным лимитом риска на позицию. |
| **Выход и SL/TP** | Единая `evaluateExitPolicy()` (`EXIT_LOGIC_VERSION = 2`), уровни `structuralExitLevels.ts`, анти-вик SL = `5с`, при простоях реплей 1m/5m/15m (`gapReplayRuntime`, 120с / 3 попытки -> `FALLBACK_LIVE`). | Та же `evaluateExitPolicy()` (`EXIT_LOGIC_VERSION = 2`) и `structuralExitLevels.ts`, анти-вик SL = `25с` + биржевые SL/TP ордера (`FAILED_RETRY_NEEDED` -> метрика `real_sl_placement_failed` -> повтор каждые 20с), реплей гепов отключён (`!trade.isReal`). |

---

## 6. Расчёт Trailing Stop по плечам (M0.6)

Параметры в `server/services/exitPolicy.ts:360-423` и `virtualTradeEngine.ts:100-101`:
- Активация: `trailingStopTriggerPnlPct = 14.0%` чистого ROE (`netPnlPct`), с учётом модельных round-trip издержек (`0.16%` от нотионала = `0.16% * leverage` от маржи).
- Дистанция трейлинга от пика: `trailingStopDistancePct = 3.0%` ROE (`effectiveTrailRatio = 0.03 / leverage` по цене). При активации пол безубытка поднимается до `entry * (1 ± (roundTripCost + 0.0002))`.

| Плечо | Требуемое движение цены для активации (`+14%` ROE + `0.16% * lev` издержек) | Дистанция трейлинга от пика цены (`3.0% / leverage`) | Откат цены в % от входа для срабатывания закрытия с порога активации |
| :---: | :---: | :---: | :--- |
| **`2x`** | **`7.16%`** (`(14% + 0.32%) / 2`) | **`1.50%`** от пиковой цены | При пике `+7.16%` закрытие срабатывает около `+5.55%` (пол безубытка `+0.18%`). |
| **`3x`** | **`4.83%`** (`(14% + 0.48%) / 3`) | **`1.00%`** от пиковой цены | При пике `+4.83%` закрытие срабатывает около `+3.78%` (пол безубытка `+0.18%`). |
| **`5x`** | **`2.96%`** (`(14% + 0.80%) / 5`) | **`0.60%`** от пиковой цены | При пике `+2.96%` закрытие срабатывает около `+2.34%` (пол безубытка `+0.18%`). |

**Фактическая доля сделок, достигавших `>= 14%` ROE (по `maxReachedPnl` в доступных снимках):**
- В текущей `database.json` (35 сделок): **`2 / 35` (`5.71%`)** по пиковому `maxReachedPnl` (`16.38%` и `14.49%`), `0 / 35` по финальному `pnlPercent`.
- В сохранённом экспорте `reports/state_export/trades_sanitized.json` (`232` закрытые сделки): **`5 / 232` (`2.16%`)** по `maxReachedPnl` (`56.73%`, `48.79%`, `44.06%`, `16.38%`, `14.49%`) и `7 / 232` (`3.02%`) по финальному `pnlPercent`.
- **Вывод:** из-за высокого порога `14.0%` ROE (> `7.16%` хода цены при `2x` и `4.83%` при `3x`) на текущих данных trailing stop активируется менее чем в `2.2–5.7%` сделок. (Настройки по требованию «НЕ НАВРЕДИ» не менялись.)
