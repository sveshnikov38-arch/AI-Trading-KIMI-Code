# Remediation Changelog

## [2.1.0] - 2026-08-14

### Added
- Automated verification scripts: `scripts/verify-install.ts`, `scripts/verify-integration.ts`, `scripts/verify-integration-wiring.ts`, `scripts/verify-runtime-bundle.ts`, `scripts/verify-secrets.ts`.
- Structured documentation: `REMEDIATION_REPORT.md`, `CHANGELOG_REMEDIATION.md`, `DEPLOYMENT_RUNBOOK.md`, `ROLLBACK_RUNBOOK.md`, `MIGRATION_GUIDE.md`, `INTEGRATION_MANIFEST.json`.
- Strict authentication middleware (`authMiddleware`) enforcement across all `/api` routes in `server.ts`.

### Changed
- Refactored `server.ts` to use `dbAtomicStore` for all state persistence operations.
- Updated `npm run test:runtime` to execute process-isolated testing against `dist/server.cjs`.
- Standardized trade audit schema fields (`dataOrigin`, `decisionSource`, `closeReasonCode`, `stateRevision`).

### Fixed
- Fixed lockfile desynchronization between `package.json` and `package-lock.json`.
- Removed startup database mutations (synthetic `aiCommitteeHistory` generation).
- Reinforced real-trading execution guard (`ENABLE_REAL_TRADING=false` returns 403 Forbidden).


## Unified evidence, execution and governance hardening (2026-12-19)

- Public Git history no longer contains `database.json`, `settings.json`, trading archives, backups, learning journals or dated evidence reports. These files remain local and are ignored by Git.
- Added `settings.example.json` with `exchangeApiConfig.isEnabled=false` and REAL disabled by default. Preview hosts and isolated runtime paths are configurable through `VITE_ALLOWED_HOSTS` and `PREVIEW_RUNTIME_DIR`.
- Restored offline WEEX history verification through `npm run probe:weex-history`.
- Forward evaluator V2 shares `productionTradeReplay.ts` with the production-path backtest. Grid DCA now uses weighted entry prices and canonical NET/exit logic. Legacy V1 outcomes remain valid.
- Strict no-position evidence now covers execution rejection after committee approval only when lifecycle is REJECTED/NO_TRADE and no linked trades, orders or balance mutations exist.
- Added cohort analytics at `GET /api/analytics/cohort-performance`: NET expectancy, CI95, Profit Factor, drawdown, losing streak, tail loss and cost sensitivity. Schema V2 includes CLOSED trades only, separates PAPER/REAL cohorts and excludes missing NET rather than zeroing it.
- Added paired Champion–Challenger comparison of WITHOUT_OWN_AGENT versus FULL_COMMITTEE outcomes for the same correlation IDs, with N>=30 and CI95. Candidate journals retain evidence correlation IDs and mark drift review recommendations without automatic activation.
- Added expected-NET entry checks: take profit must exceed round-trip costs. Added REAL cluster concentration limits for the same signal family and side (`realMaxClusterRiskPct`, default 1.5%).
- Added `riskRewardGuard.test.ts`, `cohortPerformanceAnalytics.test.ts` and regression scenarios for DCA replay, execution-rejected no-position evidence and REAL concentration.
