# План персистентности и защиты от откатов (N5)

## 1. Проверка гипотезы пробы сохранности (N5.2)

- **Наблюдение на рестарте контейнера (`2026-11-26T07:36:14Z`):**
  - Отслеживаемый в git-снимке файл `data/_persistence_probe.json` откатился с `counter: 117` назад к значению `98` от снимка `2026-11-24`.
  - Исключённый через `.gitignore` файл `data/_persistence_probe_ignored.json` сохранил локальное состояние (`ignoredCounter: 20`).
- **Вывод:** Эфемерный диск контейнера при пробуждении восстанавливает tracked-файлы из базового снимка. Исключение runtime-файлов и архивов в `.gitignore` необходимо, но для гарантированной сохранности между полными пересборками/миграциями контейнера требуется внешний PostgreSQL (`DATABASE_URL`).

## 2. Обновление `.gitignore` и команды для Git

В `.gitignore` добавлены:
- `data/trades-archive.jsonl`
- `data/known_good/`
- `data/recovered/`
- `data/_persistence_probe.json`
- `data/backups/_persistence_probe_copy.json`
- `data/real_risk_state.json`

> Примечание: в локальном окружении `/app/applet` отсутствует каталог `.git`, поэтому `git rm --cached` не выполнялся локально. При синхронизации с git-репозиторием выполните:
> ```bash
> git rm --cached -r --ignore-unmatch data/trades-archive.jsonl data/known_good data/recovered data/_persistence_probe.json data/backups/_persistence_probe_copy.json data/real_risk_state.json
> ```

---

## 3. Полевой аудит хранимого состояния

### 3.1. `settings.json` (конфигурация и секреты)
- **Секреты / PII (НЕЛЬЗЯ экспортировать или логировать в открытом виде):**
  - `exchangeApiConfig.apiKey`, `apiSecret`, `password` (WEEX API).
  - `telegramBots[].botToken`, `telegramBots[].chatId`.
  - `discordWebhooks[].webhookUrl`.
- **Торговые и системные параметры:**
  - Режимы: `tradingMode`, `tradingExecutionMode`, `tradingMarketMode`, `allowedTradingDirections`, `activeStrategy`, `isAutopilotEnabled`.
  - Риск и лимиты: `realRiskGuardEnabled` (по умолчанию `true`), `realStartingDepositUsd` (`150`), `realMaxDrawdownPct` (`3`), `realPerTradeRiskPct` (`0.75`), `maxActivePositionsVirtual`, `maxActivePositionsReal`, `maxSameDirectionPositions`.
  - Фильтры, модель и флаги: `modelWeights`, `costModel`, `btcFreshnessFastLoopEnabled`, `evidenceRequiredExitLogicVersion`, `evidenceUsesArchive`, `aiDailyBudgetEnabled`, `disabledPatterns`, `aiExpertTraderInstructions`.

### 3.2. `database.json` (активная база рантайма)
Фактические ключи верхнего уровня (проверено по текущему `database.json`):
- `settings` (`obj(4)`) — в т.ч. `main.virtualBalance`, `main.startOfDayBalance`, `main.startOfWeekBalance`.
- `trades` (`arr(34)`) — открытые и недавние закрытые сделки (виртуальные и реальные).
- `knowledge` (`arr(515)`) — правила базы знаний ИИ (`active` и `isArchived`).
- `agentExchangeLogs` (`arr(100)`) — последние логи обмена агентов.
- `aiCommitteeHistory` (`arr(0)`) — история решений комитета.
- `aiExpertTraderInstructionsHistory` (`arr(20)`) — история версий инструкций.
- `optimizerSummary` (`obj(4)`) — итоги оптимизатора.
- `aiPerformanceReports` (`arr(50)`) — отчёты производительности ИИ.
- `retrospectiveMemory` (`arr(40)`) — ретроспективные микро-уроки.
- `decisionBundles` (`arr(102)`) — связки корреляции решений (`HUNTER`/`BEAR`/исполнение).
- `prolivPeaks` (`arr(100)`) — зафиксированные экстремумы проливов.
- `paperLedger` (`obj(1)`), `paperIntentLog` (`obj(1)`) — бухгалтерия и журнал намерений paper-сделок.
- `virtualBalance`, `stateRevision`, `updatedAt`.

### 3.3. Отдельные JSON / JSONL файлы в `data/`
- `data/real_risk_state.json` — HWM, текущая `equity`, `equityUpdatedAt`, `locked`, `lockedAt`, `reason`, `lastRearmedAt` (`RealRiskGuard`).
- `data/trades-archive.jsonl` — долгосрочный архив закрытых сделок (в т.ч. `legacyCohort: true, source: "recovered"`).
- `data/learning-cells.json` — статистика ячеек обучения (`pattern | side | regime`).
- `data/quant-model-v2.json` — веса калиброванной модели v2.
- `data/heartbeat.json`, `data/downtime-log.json`, `data/funnel.json` — пульс циклов, простои и счётчики воронки.

### 3.4. Текущее покрытие `server/postgresDb.ts`
На текущий момент в `initPostgresSchema()` реализованы только 3 таблицы:
1. `trades` (`id`, метаданные + `raw_data JSONB`).
2. `knowledge_rules` (`id`, параметры правила + `raw_data JSONB`).
3. `system_settings` (`key`, `value_json JSONB`).

**Пробелы `postgresDb.ts` (пока хранятся только на локальном диске):**
- `real_risk_state` (`hwm`, `equity`, `locked`, `reason`, `equity_updated_at`).
- `trades_archive` (аналог `data/trades-archive.jsonl`).
- `learning_cells` (`data/learning-cells.json`) и `quant_model_v2` (`data/quant-model-v2.json`).
- Вторичные массивы из `database.json`: `decisionBundles`, `retrospectiveMemory`, `prolivPeaks`, `paperLedger`, `paperIntentLog`, `aiPerformanceReports`, `aiExpertTraderInstructionsHistory`.

---

## 4. Пошаговая настройка бесплатного PostgreSQL (Neon / Supabase)

1. **Создать бесплатную БД:**
   - **Neon (рекомендуется для scale-to-zero):** создать проект на `neon.tech` -> скопировать connection string (`postgresql://user:pass@ep-...neon.tech/neondb?sslmode=require`).
   - **Supabase:** создать проект -> Settings -> Database -> Connection String (URI с Session/Transaction pooler или direct).
2. **Указать переменную окружения в среде запуска:**
   - Добавить `DATABASE_URL="postgresql://..."` в секреты окружения (не коммитить в `.env`!).
   - При необходимости отключить SSL для локальной БД задать `PGSSLMODE=disable` (для Neon/Supabase оставить SSL включённым, `rejectUnauthorized: false` уже настроено в `server/postgresDb.ts:33`).
3. **Проверка инициализации:**
   - При старте сервера `isPostgresConfigured()` (`server/postgresDb.ts:11`) обнаружит `DATABASE_URL`, вызовет `initPostgresSchema()` и начнёт upsert в таблицы `trades`, `knowledge_rules`, `system_settings`.
4. **Дальнейшее расширение (следующий этап при необходимости):**
   - Добавить в `postgresDb.ts` таблицу `kv_runtime_state(key TEXT PRIMARY KEY, value_json JSONB, updated_at TIMESTAMPTZ)` для репликации `real_risk_state`, `learning-cells`, `quant-model-v2` и `paperLedger`, а также `trades_archive` для зеркалирования JSONL.

---

## 5. Анализ деградации при недоступности БД / сбросе диска

- **Если `DATABASE_URL` не задан или PostgreSQL временно недоступен:** система работает через атомарную локальную запись (`atomicDbSaver.ts` + `data/*.json`), при ошибках записи в PG логирует предупреждение без остановки торговых циклов.
- **Риск при полном сбросе эфемерного контейнера без внешнего PG:**
  - Реальный риск-контроль (`data/real_risk_state.json`) при сбросе инициализируется заново от `realStartingDepositUsd` (`150 USDT`) и потребует одного 60-секундного опроса биржи (до него входы заблокированы причиной `real_guard_stale_equity` > 90 с).
  - Виртуальное обучение продолжит работу непрерывно, но локальная статистика чистых сделок в `data/trades-archive.jsonl` без внешнего хранилища может откатиться. Поэтому до включения `tradingMode: "real"` рекомендуется подключить `DATABASE_URL` и регулярно делать санитизированный снимок через `scripts/exportSanitizedState.ts`.
