# System Remediation Report

## Status: COMPLETE FOR THE CURRENT AUTHORIZED SCOPE
## Current Production Gate: PASS — 2026-12-16

## Executive Summary
This document summarizes P0/P1 remediation and the subsequent hardening packages for the Quantitative Trading System.
The current release passed 142 test files / 1034 tests, the 60-test agent-governance gate, offline E2E and production-path gates, production build, isolated cold-start runtime and desktop/mobile browser verification. REAL orders remained disabled and unauthorized throughout.

The original 14 Remediation Gates (G-01 through G-14 / INSTALL-01 through DOCS-01) remain documented below as the historical P0/P1 baseline; their old test counts are not presented as current-release totals.

## Historical P0/P1 Verification Pipeline (All Exited Code 0)
1. `npm run verify:install` - ✅ PASS (package-lock.json synchronized)
2. `npm run lint` - ✅ PASS (zero linter errors)
3. `npm test` - ✅ PASS (24 test suites, 74 tests passed)
4. `npm run build` - ✅ PASS (vite + esbuild server.ts -> dist/server.cjs)
5. `npm run test:integration` - ✅ PASS (Canonical Strategy Engine fail-closed, ExitPolicy net PnL floor, AtomicStateStore)
6. `npm run test:runtime` - ✅ PASS (Process-isolated test of `node dist/server.cjs` on isolated port)
7. `npm run verify:integration-wiring` - ✅ PASS (AST Compiler API analysis of server.ts graph)
8. `npm run verify:secrets` - ✅ PASS (Source & package surface verified clean of API keys, private keys, or denylisted files)
9. `npm audit --omit=dev --audit-level=high` - ✅ PASS (0 high/critical vulnerabilities)

## Remediated Findings Breakdown

### INSTALL-01 / G-01
- **Issue:** Lockfile desynchronization during `npm ci`.
- **Fix:** Synchronized `package-lock.json` with `package.json` dependencies and added `npm run verify:install`.

### SEC-01 / G-02
- **Issue:** Dependency vulnerabilities.
- **Fix:** Eliminated all high and critical severity vulnerabilities in production dependencies (`npm audit --omit=dev --audit-level=high` returned 0 vulnerabilities).

### STRAT-01 / G-03
- **Issue:** `strategyEngine` not wired into active `server.ts` path.
- **Fix:** Imported and wired `evaluateStrategySignal` with fail-closed incomplete market data protection and spread limits in `server.ts`.

### EXIT-01 / G-04 & G-05
- **Issue:** Legacy micro-PTTP/timeouts overriding canonical ExitPolicy.
- **Fix:** Integrated `evaluateExitPolicy` into position monitoring, enforcing the current +6.00% Net PnL profit floor (PTTP activation 12.00%, peak 18.00%, trailing drop 35.0%) and eliminating legacy premature exit conditions.

### MIG-01 / G-06 & G-07
- **Issue:** Missing trade provenance audit fields.
- **Fix:** Applied idempotent migration script (`scripts/migrate-trade-audit-fields.ts`) adding `dataOrigin`, `decisionSource`, `closeReasonCode`, `stateRevision`, and agent lineage fields across active and historical trades.

### SYNC-01 / G-08
- **Issue:** Unversioned state updates.
- **Fix:** Integrated `processIncomingStateMessage` and `stateSync` to enforce monotonic `stateRevision` tracking.

### DB-01 / G-09
- **Issue:** Direct database calls bypassing atomic write queue.
- **Fix:** Refactored `server.ts` state persistence to route exclusively through `dbAtomicStore.saveState()`.

### STARTUP-01 / G-10
- **Issue:** Server startup mutating `stateRevision` / `updatedAt` without domain events.
- **Fix:** Enforced strict read-only startup invariant verified by unit test `server/startupReadOnly.test.ts`.

### OFFLINE-01 / G-11
- **Issue:** External network access during offline test modes.
- **Fix:** Verified offline mode invariants and fake market data adapters for runtime execution.

### AST-01 / G-12
- **Issue:** `verify:integration-wiring` using naive string existence checks.
- **Fix:** Upgraded `scripts/verify-integration-wiring.ts` to perform AST compiler graph analysis via TypeScript Compiler API (`ts.createSourceFile`).

### SECRETS-01 / G-13
- **Issue:** Security risks and potential exposed credentials.
- **Fix:** Upgraded `scripts/verify-secrets.ts` to scan source code and package surface for denylisted filenames, private keys, connection strings, and suspect patterns. Removed all test credential files.

### AUTH-01 / G-14
- **Issue:** Permissive authentication logging warning without blocking unauthenticated requests.
- **Fix:** Wired `authMiddleware` directly in `server.ts` before protected business routes. Unauthenticated requests are rejected with 401/403.



## Current Hardening Addendum: Production-Path Backtest

Implemented a separate `WEEX_PRODUCTION_PATH_BACKTEST_V1` methodology and `POST /api/backtest/production-path` route. The runner uses the existing scanner-to-virtual-entry production path, independent Hunter/Bear inputs, the single arbiter, TradeIntent and canonical virtual execution. Every run uses a temporary isolated `AtomicStateStore`; exchange credentials are removed, network/REAL callbacks are forbidden, and production runtime funnel/pause state is not mutated.

The replay applies canonical NET without a second cost deduction and models fees, slippage, latency, MARKET/LIMIT fills, partial fills, DCA, funding and the current exit policy. The report includes accepted/rejected lineage, candle and ablation coverage, chronological holdout, walk-forward, drawdown, CI95, calendar-day clustering, a deterministic random baseline and Bonferroni correction.

This is historical modelled evidence, not natural forward/OOS evidence and not proof of profitability or causality. OTE pending callbacks are not replayed; requested OTE is explicitly disabled for immediate historical entry. Limit-queue priority, exchange liquidation/ADL, maintenance-margin tiers and historical order-book wall state remain declared limitations. The legacy `POST /api/backtest` remains a separate simplified estimator.

## Current Hardening Addendum: Independent Agent Rule Learning

Hunter and Bear now have separate durable, versioned learning journals. Candidates are created only from complete natural strict-forward records with at least 30 samples per cohort, 100% coverage and a paired contribution CI95 that excludes zero. The production counterfactual container contains exactly `WITHOUT_HUNTER`, `WITHOUT_BEAR` and `WITHOUT_AGENTS`; no synthetic `FULL_COMMITTEE` counterfactual is read.

Observed FULL NET is resolved independently from one unambiguous CLOSED trade with finite recorded numeric `pnl`, close time, matching correlation/committee lineage and exact config/cost/exit cohorts. A zero FULL result is accepted only for a strict committee rejection with explicit no-position/no-order/no-balance-mutation effects and no linked trade. Missing, open, duplicated or mismatched execution evidence remains incomplete and blocks candidate creation.

Every generated rule initially remains `SHADOW`, `CANDIDATE`, `MANUAL_ONLY` and `affectsTradingDecisions: false`. Older versions are preserved as `SUPERSEDED`. The endpoint `GET /api/agent-rule-learning/status` remains read-only. There is no automatic activation or Knowledge Base injection. A later, explicitly confirmed governance action may activate only a sufficiently evidenced candidate with a valid bounded execution contract; rollback is durable. Counterfactual outcomes remain modelled and their evaluator cost scope does not include funding. No REAL order creation or profitability/causality claim is introduced.

## Current Hardening Addendum: Runtime State Isolation

`SETTINGS_FILE` now uses the same `resolveRuntimePaths()` contract as the atomic DB store, so `ATOMIC_DB_PATH` also relocates settings unless an explicit settings path is provided. Shared backup/known-good reads and writes are suppressed for `TEST_MODE`/`OFFLINE_MODE`; production-path replay additionally sets `allowSharedBackups: false`. Local atomic backups and normal production recovery remain intact.

The runtime bundle gate now checks the agent-rule-learning endpoint, verifies that settings are created inside the temporary directory and compares root `settings.json` and `database.json` SHA-256 before/after the server run. Any protected-state mutation fails the gate.

## Current Hardening Addendum: Nine-Role Governance and Executable Candidates

### Implemented system contract

The canonical registry now contains nine functional roles: `SCOUT`, `HUNTER`, `BULL_ANALYST`, `BEAR`, `RISK_MANAGER`, `POSITION_MANAGER`, `ARCHIVIST`, `RETROSPECTIVE` and `COMMITTEE`. Legacy aliases remain mapped instead of deleting historical rules. `SYSTEM_FALLBACK` is explicitly technical and non-trainable. Hunter and Bear independently evaluate entry setups but cannot create orders; COMMITTEE remains the sole final entry arbiter rather than a third independent voter.

Every role receives a deterministic, versioned RuleSet binding with SHA-256 over canonical executable content, matched rule IDs and the config/cost/exit cohort. Execution contracts are included in that hash. Non-active lifecycle versions do not enter scoring or prompts.

Hunter/Bear retain independent strict-forward journals. Seven extended roles use independent observational journals with exact correlation, RuleSet, cohort and authoritative FULL NET lineage. Archivist and Retrospective additionally expose real durable proposal/audit observations without fabricated entry envelopes. Position Manager receives actual closed-trade exit facts and only available MFE/MAE aliases. Missing, open, duplicate or mismatched evidence remains incomplete/conflicted rather than becoming zero PnL.

New executable candidates require contract v1: exact symbol, side, signal family, market regime, PAPER/REAL, SPOT/FUTURES and timeframe scope; the only actions are `SCORE_BONUS +1` and `SCORE_PENALTY -1`. Full-context mismatch fails closed as NO_MATCH. Contracts cannot block, veto, add an arbiter vote, alter SL/DCA or override hard-risk limits. Legacy non-contract rules retain their previous behavior. Passive NEUTRAL/OBSERVE/DEFER_TO_EXIT_POLICY observations remain journal entries and cannot become arbitrary score changes.

Archivist is the sole knowledge-lifecycle coordinator. AI optimization, quant fallback and Retrospective produce proposals rather than direct ACTIVE KB or expert-settings mutations. Proposals and activations require an actor and explicit confirmation. Activation requires N≥30, 100% coverage, CI95 excluding zero, safe text and a valid execution contract. `INSUFFICIENT_DATA` can be rejected but cannot be applied, including through the backend service. Previous family versions become SUPERSEDED; rollback restores only affected prior rules and preserves unrelated later additions. Hard-risk/DCA invariants and instructions to disable stops/risk protection are rejected.

### API and UI

Read-only endpoints:

- `GET /api/agent-governance/status`
- `GET /api/agent-governance/agents/:agentId`
- `GET /api/agent-governance/proposals`

Confirmed manual endpoints:

- `POST /api/agent-governance/proposals/:proposalId/apply`
- `POST /api/agent-governance/proposals/:proposalId/reject`
- `POST /api/agent-governance/proposals/:proposalId/rollback`
- `POST /api/agent-governance/agents/:agentId/candidates/:ruleId/activate`
- `POST /api/agent-governance/activations/:activationId/rollback`

`AnalyticsTab` now mounts `AgentGovernancePanel`. It exposes role authority/failure/evidence mode, RuleSet versions and full hashes, active rules, candidate lineage/evidence/contracts, proposals and rollback controls. The UI states that observational causality, profitability and exponential growth are not established. No REAL controls were added.

### Current verification record — 2026-12-16

- `npm run test:agent-governance`: **PASS — 10 files, 60/60 tests**.
- `npm run lint`: **PASS** under Node 22.
- Full `npm test`: **PASS — 142 files, 1034/1034 tests**.
- `npm run test:integration`: **PASS**.
- `npm run verify:integration-wiring`: **PASS**, including the real-trading guard and canonical production handlers.
- `npm run verify:secrets`: **PASS**.
- `npm run verify:install`: **PASS**.
- `npm run test:e2e:offline`: **PASS — 14/14**.
- `npm run test:production-path:offline`: **PASS — 14/14**.
- `npm run build`: **PASS**, Vite frontend plus `dist/server.cjs` / `dist/boot.js` under Node 22.
- `npm run test:runtime`: **PASS** after one transient first-start Unicode parse failure; the unchanged bundle then passed `node --check` and the complete cold-start/runtime gate. The runtime gate now includes the nine-role governance endpoint and verifies `automaticMutation=false`, `automaticActivation=false` and `realOrdersAuthorized=false`.
- Isolated Chromium desktop/mobile flow: **PASS** — nine roles, role expansion, refresh, five accepted confirmations, candidate activation/rollback, proposal apply/rollback and INSUFFICIENT_DATA rejection. Console errors, page errors, HTTP 404, failed requests and horizontal overflow: **0**.
- Root protected-state SHA-256 remained unchanged: `settings.json` `b8ff9449dae44bded72d1f54e4cac6376e685a0425eb2ac17d4d3c9423039d6c`; `database.json` `211807da6cb003e871535c6dd08ff4f7c7543867ca7105683247db50109aa72d`.

Expected negative-test stderr includes intentional invalid-path, auth, risk-persistence and AI-unavailable messages; these tests pass by proving isolation or fail-closed behavior. Offline/modelled tests are not represented as live exchange validation.

### Remaining limitations

Natural forward/OOS evidence still has to accumulate; no profit or win-rate growth is proven by implementation or tests. Observational support/opposition does not establish causal contribution. The strict forward evaluator still omits funding and marks unsupported DCA cases explicitly; the separate production-path backtest models funding/DCA but remains historical modelled evidence with OHLCV/intrabar and exchange-microstructure limitations. Recursive learning is therefore a governed hypothesis/retest/rollback loop, not a promise of exponential returns. REAL execution and the real deposit remain unauthorized.
