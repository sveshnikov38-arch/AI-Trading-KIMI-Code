import fs from 'fs';
import path from 'path';
import os from 'os';
import { spawn, execSync } from 'child_process';
import http from 'http';
import crypto from 'crypto';

async function verifyRuntimeBundle() {
  console.log('=== VERIFYING RUNTIME BUNDLE (dist/server.cjs) ===\n');

  const hashFile = (filePath: string): string | null => fs.existsSync(filePath)
    ? crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
    : null;
  const protectedState = ['settings.json', 'database.json'].map(fileName => {
    const filePath = path.join(process.cwd(), fileName);
    return { filePath, before: hashFile(filePath) };
  });

  const bundlePath = path.join(process.cwd(), 'dist', 'server.cjs');
  if (!fs.existsSync(bundlePath)) {
    console.log('📦 dist/server.cjs not found. Running build...');
    execSync('npm run build', { stdio: 'inherit' });
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trade-runtime-test-'));
  const tmpDbPath = path.join(tmpDir, 'database.json');
  fs.writeFileSync(tmpDbPath, JSON.stringify({
    stateRevision: 1,
    trades: [],
    knowledge: [],
    settings: { main: { virtualBalance: 1000 } }
  }, null, 2));

  const PORT = 3039;
  const API_KEY = 'test-key-999';

  console.log(`🚀 Spawning node dist/server.cjs on port ${PORT}...`);
  const serverProcess = spawn('node', [bundlePath], {
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(PORT),
      AUTH_MODE: 'api-key',
      API_ACCESS_KEY: API_KEY,
      ENABLE_REAL_TRADING: 'false',
      OFFLINE_MODE: '1',
      TEST_MODE: '1',
      ATOMIC_DB_PATH: tmpDbPath
    },
    stdio: 'pipe'
  });

  let serverOutput = '';
  serverProcess.stdout?.on('data', (data) => {
    serverOutput += data.toString();
  });
  serverProcess.stderr?.on('data', (data) => {
    serverOutput += data.toString();
  });

  const cleanup = () => {
    try {
      serverProcess.kill('SIGKILL');
    } catch (_) {}
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (_) {}
  };

  const makeRequest = (reqPath: string, headers: Record<string, string> = {}, method = 'GET', body?: any): Promise<{ statusCode: number; data: any }> => {
    return new Promise((resolve, reject) => {
      const payload = body ? JSON.stringify(body) : undefined;
      const options: http.RequestOptions = {
        hostname: '127.0.0.1',
        port: PORT,
        path: reqPath,
        method,
        headers: {
          'Content-Type': 'application/json',
          ...headers,
          ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {})
        }
      };

      const req = http.request(options, (res) => {
        let raw = '';
        res.on('data', chunk => { raw += chunk; });
        res.on('end', () => {
          let parsed = null;
          try {
            parsed = JSON.parse(raw);
          } catch (_) {
            parsed = raw;
          }
          resolve({ statusCode: res.statusCode || 500, data: parsed });
        });
      });

      req.on('error', (err) => reject(err));
      if (payload) req.write(payload);
      req.end();
    });
  };

  // Wait for server readiness
  let isReady = false;
  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 500));
    try {
      const ping = await makeRequest('/health');
      if (ping.statusCode === 200) {
        isReady = true;
        break;
      }
    } catch (_) {}
  }

  if (!isReady) {
    console.error('❌ Server failed to start within 15s timeout!');
    console.error('Server Log Output:\n', serverOutput);
    cleanup();
    process.exit(1);
  }

  console.log('✅ Server started and listening on port', PORT);
  let failures = 0;

  try {
    // 1. Health check
    console.log('Checking GET /health...');
    const resHealth = await makeRequest('/health');
    if (resHealth.statusCode === 200) {
      console.log('  ✅ GET /health returned 200 OK');
    } else {
      console.error(`  ❌ GET /health expected 200, got ${resHealth.statusCode}`);
      failures++;
    }

    // 2. System status unauthenticated -> minimal fields
    console.log('Checking GET /api/system/status (unauthenticated)...');
    const resUnauthStatus = await makeRequest('/api/system/status');
    if (resUnauthStatus.statusCode === 200 && resUnauthStatus.data?.success === true && resUnauthStatus.data?.status === 'ONLINE') {
      if (resUnauthStatus.data?.realTradingEnabled === undefined) {
        console.log('  ✅ Unauthenticated /api/system/status returned minimal online status without sensitive internals');
      } else {
        console.warn('  ⚠️ Unauthenticated /api/system/status returned non-minimal details:', resUnauthStatus.data);
      }
    } else {
      console.error(`  ❌ GET /api/system/status unauthenticated expected 200 minimal, got ${resUnauthStatus.statusCode}`, resUnauthStatus.data);
      failures++;
    }

    // 3. System status authenticated -> full diagnostics
    console.log('Checking GET /api/system/status (authenticated)...');
    const resAuthStatus = await makeRequest('/api/system/status', { 'X-API-Key': API_KEY });
    if (resAuthStatus.statusCode === 200 && resAuthStatus.data?.success === true && resAuthStatus.data?.authMode) {
      console.log('  ✅ Authenticated /api/system/status returned full status diagnostics');
    } else {
      console.error(`  ❌ GET /api/system/status authenticated expected 200 full, got ${resAuthStatus.statusCode}`, resAuthStatus.data);
      failures++;
    }

    // 4. Protected route unauthenticated -> 401 Unauthorized
    console.log('Checking GET /api/signals (unauthenticated)...');
    const resUnauthTrades = await makeRequest('/api/signals');
    if (resUnauthTrades.statusCode === 401 || resUnauthTrades.statusCode === 403) {
      console.log(`  ✅ Unauthenticated GET /api/signals correctly rejected with ${resUnauthTrades.statusCode}`);
    } else {
      console.error(`  ❌ Unauthenticated GET /api/signals expected 401/403, got ${resUnauthTrades.statusCode}`);
      failures++;
    }

    // 5. Protected route authenticated -> 200 OK
    console.log('Checking GET /api/signals (authenticated)...');
    const resAuthTrades = await makeRequest('/api/signals', { 'X-API-Key': API_KEY });
    if (resAuthTrades.statusCode === 200 && resAuthTrades.data?.success === true) {
      console.log('  ✅ Authenticated GET /api/signals returned 200 OK');
    } else {
      console.error(`  ❌ Authenticated GET /api/signals expected 200, got ${resAuthTrades.statusCode}`, resAuthTrades.data);
      failures++;
    }

    // 6. Real trading guard -> 403 Forbidden
    console.log('Checking POST /api/real-trade/open (ENABLE_REAL_TRADING=false)...');
    const resRealTrade = await makeRequest('/api/real-trade/open', { 'X-API-Key': API_KEY }, 'POST', { symbol: 'BTCUSDT', amount: 100 });
    if (resRealTrade.statusCode === 403 && resRealTrade.data?.success === false) {
      console.log('  ✅ Real trading attempt correctly blocked with 403 when ENABLE_REAL_TRADING=false');
    } else {
      console.error(`  ❌ Real trade expected 403, got ${resRealTrade.statusCode}`, resRealTrade.data);
      failures++;
    }

    // 7. Pipeline audit exposes actual offline consistency diagnostics
    console.log('Checking GET /api/pipeline-audit (authenticated, offline)...');
    const resPipelineAudit = await makeRequest('/api/pipeline-audit', { 'X-API-Key': API_KEY });
    if (
      resPipelineAudit.statusCode === 200
      && resPipelineAudit.data?.audit?.connectivity?.status === 'OFFLINE_TEST_MODE'
      && resPipelineAudit.data?.audit?.dataConsistency?.summary?.errors === 0
    ) {
      console.log('  ✅ Pipeline audit returned offline connectivity and consistent synthetic state');
    } else {
      console.error(`  ❌ Pipeline audit diagnostics expected 200 with zero consistency errors, got ${resPipelineAudit.statusCode}`, resPipelineAudit.data);
      failures++;
    }

    // 8. Dedicated read-only ecosystem consistency endpoint
    console.log('Checking GET /api/system/ecosystem-consistency (authenticated)...');
    const resConsistency = await makeRequest('/api/system/ecosystem-consistency', { 'X-API-Key': API_KEY });
    if (
      resConsistency.statusCode === 200
      && resConsistency.data?.success === true
      && resConsistency.data?.data?.summary?.errors === 0
      && Array.isArray(resConsistency.data?.data?.issues)
    ) {
      console.log('  ✅ Ecosystem consistency endpoint returned a bounded read-only report');
    } else {
      console.error(`  ❌ Ecosystem consistency expected 200 with zero errors, got ${resConsistency.statusCode}`, resConsistency.data);
      failures++;
    }

    // 9. Agent ablation endpoint must expose methodology, not invent counterfactual PnL
    console.log('Checking GET /api/analytics/agent-contribution (authenticated, empty state)...');
    const resAgentContribution = await makeRequest('/api/analytics/agent-contribution', { 'X-API-Key': API_KEY });
    if (
      resAgentContribution.statusCode === 200
      && resAgentContribution.data?.success === true
      && resAgentContribution.data?.report?.status === 'INSUFFICIENT_LINEAGE'
      && resAgentContribution.data?.report?.methodology?.missingCounterfactualPnl === 'NEVER_ZEROED_OR_ESTIMATED'
      && resAgentContribution.data?.report?.methodology?.executionEffects === 'READ_ONLY_NO_TRADING_MUTATIONS'
      && resAgentContribution.data?.report?.methodology?.forwardOos === 'FROZEN_AT_DECISION_COMPLETE_POST_DECISION_OHLCV_ONLY'
      && resAgentContribution.data?.report?.methodology?.forwardCounterfactualExecution === 'MODELLED_NOT_ACTUAL_EXECUTION'
      && resAgentContribution.data?.report?.coverage?.eligibleRejectedSamples === 0
      && resAgentContribution.data?.report?.coverage?.strictForwardEligibleSamples === 0
      && resAgentContribution.data?.report?.coverage?.strictForwardExcludedSamples === 0
      && resAgentContribution.data?.report?.coverage?.forwardPending === 0
      && resAgentContribution.data?.report?.coverage?.forwardFailed === 0
      && resAgentContribution.data?.report?.coverage?.forwardUnsupported === 0
      && resAgentContribution.data?.report?.coverage?.forwardConflict === 0
      && Array.isArray(resAgentContribution.data?.report?.cohorts)
    ) {
      console.log('  ✅ Agent contribution endpoint returned a bounded read-only report without inferred PnL');
    } else {
      console.error(`  ❌ Agent contribution expected 200 with strict empty-state methodology, got ${resAgentContribution.statusCode}`, resAgentContribution.data);
      failures++;
    }

    // 10. Independent agent rule-learning status is read-only and observation-only.
    const resAgentRules = await makeRequest('/api/agent-rule-learning/status', { 'X-API-Key': API_KEY });
    if (
      resAgentRules.statusCode === 200
      && resAgentRules.data?.success === true
      && resAgentRules.data?.data?.independentJournals === true
      && resAgentRules.data?.data?.affectsTradingDecisions === false
      && resAgentRules.data?.data?.agents?.HUNTER?.methodology?.authoritativeFullObservedNetRequired === true
      && resAgentRules.data?.data?.agents?.BEAR?.methodology?.missingFullNetPolicy === 'NEVER_ZEROED_EXCEPT_STRICT_NO_POSITION'
    ) {
      console.log('  ✅ Agent rule-learning endpoint exposed independent shadow-only journals');
    } else {
      console.error(`  ❌ Agent rule-learning status expected independent read-only journals, got ${resAgentRules.statusCode}`);
      failures++;
    }

    // 11. Governance status is read-only, complete and cannot authorize REAL orders.
    console.log('Checking GET /api/agent-governance/status (authenticated, empty state)...');
    const resGovernance = await makeRequest('/api/agent-governance/status', { 'X-API-Key': API_KEY });
    const governanceAgents = resGovernance.data?.data?.agents;
    const governanceIds = Array.isArray(governanceAgents) ? governanceAgents.map((agent: any) => agent.id) : [];
    const expectedGovernanceIds = [
      'SCOUT', 'HUNTER', 'BULL_ANALYST', 'BEAR', 'RISK_MANAGER',
      'POSITION_MANAGER', 'ARCHIVIST', 'RETROSPECTIVE', 'COMMITTEE'
    ];
    if (
      resGovernance.statusCode === 200
      && resGovernance.data?.success === true
      && resGovernance.data?.data?.coordinator === 'ARCHIVIST'
      && resGovernance.data?.data?.automaticMutation === false
      && resGovernance.data?.data?.automaticActivation === false
      && resGovernance.data?.data?.realOrdersAuthorized === false
      && JSON.stringify(governanceIds) === JSON.stringify(expectedGovernanceIds)
      && governanceAgents.every((agent: any) => agent.ownsIndependentRules === true
        && agent.automaticActivation === false
        && typeof agent.ruleSet?.ruleSetHash === 'string'
        && agent.ruleSet.ruleSetHash.length === 64)
      && governanceAgents.find((agent: any) => agent.id === 'COMMITTEE')?.executionAuthority === 'SOLE_FINAL_ENTRY_ARBITER'
      && resGovernance.data?.data?.technicalRuntimeRoles?.some((role: any) => role.id === 'SYSTEM_FALLBACK' && role.trainable === false)
    ) {
      console.log('  ✅ Governance endpoint exposed nine roles with manual-only lifecycle and REAL disabled');
    } else {
      console.error(`  ❌ Governance status expected nine safe canonical roles, got ${resGovernance.statusCode}`, resGovernance.data);
      failures++;
    }

  } catch (err: any) {
    console.error('❌ Exception during runtime assertions:', err.message);
    failures++;
  } finally {
    const isolatedSettingsUsed = fs.existsSync(path.join(tmpDir, 'settings.json'));
    cleanup();
    for (const protectedFile of protectedState) {
      if (hashFile(protectedFile.filePath) !== protectedFile.before) {
        console.error(`  ❌ Runtime isolation modified protected file: ${protectedFile.filePath}`);
        failures++;
      }
    }
    if (!isolatedSettingsUsed) {
      console.error('  ❌ Runtime did not resolve settings.json inside the isolated temporary directory');
      failures++;
    }
  }

  console.log('\n========================================');
  if (failures === 0) {
    console.log('🎉 RUNTIME BUNDLE VERIFICATION PASSED!');
    process.exit(0);
  } else {
    console.error(`❌ RUNTIME BUNDLE VERIFICATION FAILED WITH ${failures} ERRORS.`);
    process.exit(1);
  }
}

verifyRuntimeBundle();
