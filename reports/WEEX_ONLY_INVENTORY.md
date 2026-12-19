# Инвентаризация и план удаления привязок к сторонним биржам (WEEX-Only Cleanup)

Дата: 2026-12-01  
Основание: Раунд 16, раздел 1 (единственная поддерживаемая биржа системы — **WEEX**, в боевом коде, фронтенде и скриптах исследования не должно оставаться привязок к сторонним биржам).

---

## 1. Боевой серверный код и скрипты (`server.ts`, `server/`, `src/`, `scripts/`)

| Файл : строка | Что найдено | Потребители по `grep` | Действие |
| :--- | :--- | :--- | :--- |
| `server/services/marketDataHubService.ts:104-108` | Инициализация `ccxt.okx`, `ccxt.gate` (`gateio`), `ccxt.kucoin`, `ccxt.bitget`, `ccxt.htx` в `this.ccxtExchanges` | По `grep` по `server.ts`, `server/`, `src/`, `scripts/`: прямой вызов `getExchangeInstance('okx'|...)` или обращение к не-WEEX ключам `ccxtExchanges` в боевом коде имеет **0 потребителей** (`tickerSyncService.ts:106` перебирает только `['weex']`, `marketDataCollectorService.ts:821` берёт `'weex'`, `marketRoutes.ts:245` и `:277` берут `'weex'`, `exchangeExecutionService.ts` работает только с `'weex'`). Единственный тест `marketDataHubService.test.ts:26` проверял `okx`. | Удалить не-WEEX адаптеры, оставить только `weex: new ccxt.weex(...)` |
| `server/services/marketDataHubService.ts:113,257,276-283,304-311` | Список `['okx', 'gateio', 'gate', 'weex']`, ветка `!isWeex` добавления в `restBlockedExchanges`, комментарии про «auxiliary exchanges» | Внутренняя логика `MarketDataHubService.initMarkets()` | Упростить: всегда `defaultType = 'swap'` для `weex`, убрать `!isWeex` ветку |
| `server/services/exchangeConnector.ts:1-91` | Мёртвый модуль с конструкторами `ccxt.okx` (`:33`) и `ccxt.gate`/`ccxt.gateio` (`:34-36`) | По `grep -rn "exchangeConnector"` — **0 потребителей** во всём проекте (`server.ts`, `server/`, `src/`, `scripts/`) | Удалить файл `server/services/exchangeConnector.ts` и обновить `reports/WIRING_MAP.md` (`73 -> 72` модуля) |
| `server/services/tickerSyncService.ts:30,38` | Ветки `okx` и `bitget` в `getExchangeLink()` | Вызывается из `marketDataHubService.ts:193` -> `server.ts:412` и `exchangeWsManager.ts:265` (все передают `'weex'`) | Убрать `okx` и `bitget`, оставить `weex` и fallback `tradingview.com` |
| `server/services/tickerSyncService.ts:45-64` | Карты символов `kraken`, `kucoin`, `okx`, `gateio`, `htx`, `bitget` в `buildExchangeSymbolsMap()` | По `grep` результат `EXCHANGE_SYMBOLS` не используется для сторонних бирж (0 потребителей не-WEEX ключей) | Оставить только `weex` |
| `server/services/tickerSyncService.ts:118,125-128,171-180` | Проверка `['okx', 'gateio', 'weex']` и мёртвые тернарники/ветка `exName !== 'weex'` | Внутренняя логика `syncGlobalTickers()` (строка `106` уже фиксирует `exchanges = ['weex']`) | Упростить строго под `weex` |
| `server/services/exchangeWsManager.ts:14-23` | Поля `Kraken`, `Kucoin`, `Bitget`, `Gateio`, `OKX`, `HTX` в типе `ExchangeWsManagerContext.getWsTickers` | Контракт между `server.ts` / `marketDataHubService.ts` и `ExchangeWsManager`; в runtime пишутся только `WEEX` / `Weex` | Убрать сторонние поля из типа, оставить `WEEX?: Record<string, any>; Weex?: Record<string, any>` |
| `server/routes/aiRoutes.ts:742,758-765` | `(target.exchange || DEFAULT_EXCHANGE || 'weex').toLowerCase()` и динамический конструктор `(ccxt as any)[exchangeName]` в `POST /api/backtest` | Ручной эндпоинт `/api/backtest` | Привести имя биржи через `normalizeExchangeId(...)` строго к `'weex'`, убрать динамический `ccxt[exchangeName]`, создавать `new ccxt.weex(...)` |
| `server/routes/marketRoutes.ts:276-288,382-388` | Разрешение `exName` через `globalSettings.exchangeApiConfig.exchange` и поиск в `ccxtExchanges[exName]` | `GET /api/market/indicator-summary` и `GET /api/ticker` | Для не-WEEX/неизвестной биржи возвращать `404` как сейчас (`Exchange <name> not found`); для `'real'` / пустого / `'weex'` нормализовать через `normalizeExchangeId` к `'weex'` |
| `server/services/realTradeEngine.ts:79-101` | `(ccxt as any)[exchange]` и ветка `exchange === 'weex' ? 'swap' : 'future'` в `getCcxtClient` | Единственная фабрика приватных ccxt-клиентов (`server.ts:544`, `exchangeExecutionService.ts`) | Нормализовать через `normalizeExchangeId`, создавать `new ccxt.weex(...)` напрямую с `defaultType: 'swap'` |
| `server/services/realTradeEngine.ts:330` | `isWeex || client.id === 'okx' || client.id === 'bingx' || force` | Очистка триггер-ордеров в `cancelAllOrdersForSymbol()` | Заменить на `isWeex || force` |
| `server/services/activeExchange.ts:53` | `(ccxt.pro as any)[exchange] || (ccxt as any)[exchange]` | Внутренняя функция `defaultCreateClient` (`exchange` строго `SupportedExchange = 'weex'`) | Заменить на явный `(ccxt.pro as any)?.weex || ccxt.weex` без динамического `ccxt[...]` |
| `server.ts:477,483-500` | Комментарий `// For OKX, KuCoin, etc.` в `UserApiKey` и динамический `(ccxt as any)[creds.exchange]` + `'future'` в `initLiveExchange` | `grep` по `initLiveExchange` и `liveExchanges` подтверждает **0 вызовов** (`liveExchanges` нигде не читается, `initLiveExchange` нигде не вызывается) | Заменить комментарий на WEEX Passphrase, в `initLiveExchange` использовать `normalizeExchangeId` и `new ccxt.weex(...)` напрямую с `defaultType: 'swap'` |
| `src/App.tsx:1001,1165` | Условие отображения поля Passphrase: `['weex', 'okx', 'kucoin', 'bitget'].includes(...)` | UI настроек основного и доп. аккаунтов WEEX | Заменить на `=== 'weex'` |
| `src/components/TradingTerminal.tsx:24-41` | `getTradeUrl()`: кейсы `okx`, `htx`, `huobi`, `kucoin`, `gateio`, `bitget`, `kraken`, `bitfinex` (и ни одного `weex`) | Кнопка внешней ссылки в деталях сигнала (`TradingTerminal.tsx:8980`) | Добавить `case 'weex'` со ссылкой на `https://www.weex.com/trade/${weexBase}_${quote}`, убрать сторонние биржи, fallback оставить на CoinMarketCap / TradingView |
| `server/services/autoPilotEngine.ts:1405-1408` | `(ccxt as any)[config.exchange]` и `config.exchange === 'weex' ? 'swap' : 'future'` | Внутренний реальный вход автопилота (`deps.getCcxtClient`) | Убрать динамический lookup `ccxt[...]`, проверять `deps.getCcxtClient(config)` и использовать `defaultType: 'swap'` |
| `server/services/tradeManagerService.ts:307` | `(ccxt as any)[config.exchange]` | Защищённый ручной клиент в `TradeManagerService` | Заменить на явный `ccxt.weex` с `defaultType: 'swap'` |
| `server/services/telegramBotService.ts:26,71` | `(ccxt as any)[config.exchange]` | Telegram-команда проверки баланса | Использовать `ctx.getCcxtClient` / явный `ccxt.weex` |
| `server/routes/settingsRoutes.ts:544` | `(ccxt.pro as any)[exchange] \|\| (ccxt as any)[exchange]` | Проверка подключения API-ключей WEEX | Заменить на `(ccxt.pro as any)?.weex \|\| ccxt.weex` |
| `server/routes/realTradeRoutes.ts:221` | `(ccxt as any)[exchange]` | Диагностический/ручной роут реального баланса | Заменить на `exchange === 'weex' ? ccxt.weex : undefined` |
| `scripts/runEdgeSearchM2.ts:178-179,227,844-845` | `binanceusdm`, `bybit`, чтение/запись `data/backtest_cache/` | Скрипт исследования M2 v1 | Полностью удалить `binanceusdm`/`bybit` и чтение `data/backtest_cache/`, перевести M2 v2 исключительно на `data/weex_history/` (раздел 2.4) |

---

## 2. Тесты и статические проверки (что обновляем vs что сохраняем намеренно)

| Файл : строка | Что проверяет | Решение |
| :--- | :--- | :--- |
| `server/services/marketDataHubService.test.ts:26` | `expect(hub.getExchangeInstance('okx')).toBeDefined()` | Обновить: проверять `Object.keys(hub.getCcxtExchanges())` === `['weex']`, `getExchangeInstance('weex')` определён, `getExchangeInstance('okx')` === `null` |
| `server/services/tickerSyncService.test.ts:6-17` | Ссылки `okx`/`bitget` и карты `kraken`/`kucoin` | Обновить под WEEX-only (`weex` ссылка + fallback `tradingview.com`, ключи `Object.keys(map)` === `['weex']`) |
| `server/services/exchangeWsManager.test.ts:17` и `server/services/auditFixesRegression.test.ts:158` | Мок `wsTickers` с ключами `Kraken`, `OKX`, `Bitget`, `Gateio`, `Kucoin`, `HTX` | Очистить мок до `{ WEEX: {}, Weex: {} }` |
| `server/services/singleExchangeDecisions.test.ts` | Тесты изоляции: система игнорирует посторонние `binance`/`mexc` тикеры даже если они попали в map | **Оставить как есть** (регрессионная проверка однобиржевой изоляции) |
| `server/services/forcedCloseSemantics.test.ts:170,181,340` | Тесты изоляции: `FORCED_RESET` игнорирует `binance`-тик и берёт fallback | **Оставить как есть** |
| `server/services/activeExchange.test.ts:14-17,32` и `server/routes/settingsRoutes.test.ts:133,259` | Проверка принудительной нормализации legacy `'mexc'`/`'binance'`/`'bybit'` -> `'weex'` | **Оставить как есть** |
| `scripts/backtestPatterns.ts:301` | Строковый лог `live WEEX ccxt.fetchTickers (...)` (внутри `source`, обращение к `new ccxt.weex()`) | **Allowlist в `weexOnlyGuard.test.ts`** (литерал описания WEEX-тикера, не сторонняя биржа) |

