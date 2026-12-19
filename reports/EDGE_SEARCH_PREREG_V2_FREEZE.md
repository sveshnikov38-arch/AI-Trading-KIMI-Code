# Заморозка данных и кода для M2 v2 (`EDGE_SEARCH_PREREG_V2_FREEZE.md`)

Дата заморозки: 2026-12-02  
Статус данных: `FROZEN`  
Связанная пререгистрация (критерии и сетка): `reports/EDGE_SEARCH_PREREG_V2.md`

---

## 1. Состав и полнота исторических данных WEEX (`data/weex_history/`)

- **Окно данных:** `180` календарных дней (`2026-06-04T16:45:00.000Z` -> `2026-12-01T16:45:00.000Z`, `15m`, до `17 281` бара на монету).
- **Вселенная `Fixed-20`:** `20 / 20` монет загружены полностью (`0` пропусков, максимальный разрыв = `0` баров, все `180` дней).
- **Вселенная `WEEX-Top30`:** `30 / 30` монет загружены полностью (`0` пропусков, максимальный разрыв = `0` баров, все `180` дней).
- **Итого уникальных монет в расчёте:** `37` (пересечение `Fixed-20` ∩ `WEEX-Top30` = `13`).
- **Исключённых монет (история `< 90` дней внутри окна или отсутствие баров):** `0`.
- **Файлы данных:** `259` текстовых помесячных файлов `data/weex_history/<COIN>/<YYYY-MM>.csv`, общий объём CSV: `31 714 583` байт (`30.25 MB`), бинарные `.csv.gz` отсутствуют.
- **Идемпотентность манифеста:** проверена двумя последовательными запусками `npx tsx scripts/fetchWeexHistory.ts --rebuild-manifest` — получен идентичный байт-в-байт `data/weex_history/manifest.json` (`76 861` байт, SHA-256 `3e670ce3a2199542b2291e18624239f4705d49546c933149209a0568ac07c420`).

---

## 2. Замороженные контрольные SHA-256 хеши (данные + код)

| Модуль / Артефакт | SHA-256 (полный, 64 hex) |
| :--- | :--- |
| `data/weex_history/manifest.json` | `3e670ce3a2199542b2291e18624239f4705d49546c933149209a0568ac07c420` |
| `scripts/runEdgeSearchM2.ts` | `7a144318e82fffca152702fb8bc48016cf57cdb97a26640eb452a52178e223d9` |
| `scripts/fetchWeexHistory.ts` | `ecb5a08c5629ef6257dda3592429a9e207800941f340d5206ef8d1474a6d81b0` |
| `scripts/probeWeexHistory.ts` | `d2ae2ed44f3f1b1009f3961934de8546f976bbcb8105e41497f14b71c36ce85c` |
| `server/services/marketSignalScanner.ts` | `733ccc6105343b47fd2925859486987b3ca9a2531834bd63507b157930c6895e` |
| `server/services/signalEngine.ts` | `de273e9180d3a827a1a7957eb27703d40816799ca3a3cdd87f639ed3d6499aae` |
| `server/services/structuralExitLevels.ts` | `4ba7732c6879e21c7958183ebe55bc76c7a2a8b98f1bf14e1919fc4c55f91841` |
| `server/services/exitPolicy.ts` | `f797f0999e4bda19391edaa90519ea355c812116864a02e98b50e8a3c1de3c81` |
| `server/services/autoPilotEngine.ts` | `74185d45a7d4377d05ce19b8c17e87451e070f767addb357f5931da1b8bddedb` |
| `server/services/costModel.ts` | `cb4cf2f1897f1c76269ae998f410fd2d591c7fedbd65fd8d61cead9cdc13743e` |
| `server/services/realRiskGuard.ts` | `71b2c977c138271cf51eb7e8c0d451d7df68a52b618128fc9191752749daecd3` |
| `server/services/virtualTradeEngine.ts` | `5a804cd9c227b4ceac888765f50caab555e81af02592f0342999ef4b13d7c048` |
