import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const projectDir = process.cwd();
const env = { ...process.env };
const isKimiRuntime = Boolean(env.KIMI_WORKFLOW || env.KIMI_CHAT_ID || env.APP_ID);

if (isKimiRuntime) {
  const namespace = String(env.APP_ID || 'preview').replace(/[^a-zA-Z0-9_-]/g, '_');
  const runtimeDir = env.PREVIEW_RUNTIME_DIR
    ? path.resolve(env.PREVIEW_RUNTIME_DIR)
    : path.join(os.tmpdir(), `ai-trading-${namespace}`);
  fs.mkdirSync(runtimeDir, { recursive: true });

  for (const filename of ['settings.json', 'database.json']) {
    const source = path.join(projectDir, filename);
    const target = path.join(runtimeDir, filename);
    if (!fs.existsSync(target) && fs.existsSync(source)) {
      fs.copyFileSync(source, target);
    }
  }

  env.ATOMIC_DB_PATH = path.join(runtimeDir, 'database.json');
  env.ATOMIC_SETTINGS_PATH = path.join(runtimeDir, 'settings.json');
  env.REAL_CLOSE_ATTEMPTS_PATH = path.join(runtimeDir, 'real_close_attempts.json');
  env.SERVE_STATIC_FRONTEND = '1';
  console.log(`[PREVIEW RUNTIME] Atomic state directory: ${runtimeDir}`);
}

const tsxCli = path.join(projectDir, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const child = spawn(process.execPath, [tsxCli, 'server.ts', ...process.argv.slice(2)], {
  cwd: projectDir,
  env,
  stdio: 'inherit'
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => child.kill(signal));
}

child.on('error', (error) => {
  console.error('[PREVIEW RUNTIME] Failed to start development server:', error);
  process.exit(1);
});

child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 1);
});
