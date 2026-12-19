import fs from 'fs';
import path from 'path';
import { parse as parseEnv } from 'dotenv';

export const LOCAL_CREDENTIALS_ENV_KEY = 'AI_TRADING_LOCAL_CREDENTIALS_B64';

interface ExchangeCredentials {
  apiKey?: string;
  apiSecret?: string;
  password?: string;
}

interface TelegramCredentials {
  botToken?: string;
  chatId?: string;
}

export interface LocalCredentialsData {
  version: 1;
  exchange?: ExchangeCredentials;
  telegramBots?: Record<string, TelegramCredentials>;
  multiAccounts?: Record<string, ExchangeCredentials>;
}

function cleanString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function cleanExchange(value: any): ExchangeCredentials | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const cleaned: ExchangeCredentials = {};
  const apiKey = cleanString(value.apiKey);
  const apiSecret = cleanString(value.apiSecret);
  const password = cleanString(value.password);
  if (apiKey) cleaned.apiKey = apiKey;
  if (apiSecret) cleaned.apiSecret = apiSecret;
  if (password) cleaned.password = password;
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

function cleanTelegram(value: any): TelegramCredentials | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const cleaned: TelegramCredentials = {};
  const botToken = cleanString(value.botToken);
  const chatId = cleanString(value.chatId);
  if (botToken) cleaned.botToken = botToken;
  if (chatId) cleaned.chatId = chatId;
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

function cleanRecord<T>(value: any, cleaner: (entry: any) => T | undefined): Record<string, T> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const result: Record<string, T> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!/^[a-zA-Z0-9_.:-]{1,160}$/.test(key)) continue;
    const cleaned = cleaner(entry);
    if (cleaned) result[key] = cleaned;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function normalizeCredentials(value: any): LocalCredentialsData {
  const normalized: LocalCredentialsData = { version: 1 };
  const exchange = cleanExchange(value?.exchange);
  const telegramBots = cleanRecord(value?.telegramBots, cleanTelegram);
  const multiAccounts = cleanRecord(value?.multiAccounts, cleanExchange);
  if (exchange) normalized.exchange = exchange;
  if (telegramBots) normalized.telegramBots = telegramBots;
  if (multiAccounts) normalized.multiAccounts = multiAccounts;
  return normalized;
}

function hasCredentials(data: LocalCredentialsData): boolean {
  return Boolean(data.exchange || data.telegramBots || data.multiAccounts);
}

function decodeCredentials(payload: string): LocalCredentialsData {
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) throw new Error('unsupported');
    return normalizeCredentials(parsed);
  } catch {
    throw new Error('Local integration credential payload is invalid');
  }
}

export function getDefaultLocalCredentialsPath(): string {
  return process.env.LOCAL_CREDENTIALS_PATH || path.join(process.cwd(), '.env.local');
}

export function isLocalCredentialStoreEnabled(explicitPath?: string): boolean {
  if (explicitPath) return true;
  return process.env.DISABLE_LOCAL_CREDENTIALS !== '1'
    && process.env.TEST_MODE !== '1'
    && process.env.VITEST === undefined;
}

export function readLocalCredentials(filePath: string): LocalCredentialsData {
  if (!fs.existsSync(filePath)) return { version: 1 };
  const parsed = parseEnv(fs.readFileSync(filePath, 'utf8'));
  const payload = parsed[LOCAL_CREDENTIALS_ENV_KEY];
  return payload ? decodeCredentials(payload) : { version: 1 };
}

export function writeLocalCredentials(filePath: string, input: LocalCredentialsData): void {
  const credentials = normalizeCredentials(input);
  const fileExists = fs.existsSync(filePath);
  if (!fileExists && !hasCredentials(credentials)) return;

  const existing = fileExists ? fs.readFileSync(filePath, 'utf8') : '';
  const retainedLines = existing.split(/\r?\n/).filter(line => !line.startsWith(`${LOCAL_CREDENTIALS_ENV_KEY}=`));
  while (retainedLines.length > 0 && retainedLines[retainedLines.length - 1].trim() === '') retainedLines.pop();

  if (hasCredentials(credentials)) {
    if (retainedLines.length === 0) {
      retainedLines.push('# Local integration credentials; excluded from Git and website versions.');
    }
    retainedLines.push(`${LOCAL_CREDENTIALS_ENV_KEY}=${Buffer.from(JSON.stringify(credentials), 'utf8').toString('base64')}`);
  }

  const output = retainedLines.length > 0 ? `${retainedLines.join('\n')}\n` : '';
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true });
  const temporaryPath = `${filePath}.tmp_${process.pid}_${Math.random().toString(36).slice(2, 9)}`;
  try {
    fs.writeFileSync(temporaryPath, output, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temporaryPath, filePath);
    fs.chmodSync(filePath, 0o600);
  } finally {
    if (fs.existsSync(temporaryPath)) fs.rmSync(temporaryPath, { force: true });
  }

  const verified = readLocalCredentials(filePath);
  if (JSON.stringify(verified) !== JSON.stringify(credentials)) {
    throw new Error('Local integration credentials could not be verified after writing');
  }
}

export function collectLocalCredentials(settings: any): LocalCredentialsData {
  const exchange = cleanExchange(settings?.exchangeApiConfig);
  const telegramBots: Record<string, TelegramCredentials> = {};
  const multiAccounts: Record<string, ExchangeCredentials> = {};

  for (const [index, bot] of (Array.isArray(settings?.telegramBots) ? settings.telegramBots : []).entries()) {
    const cleaned = cleanTelegram(bot);
    if (cleaned) telegramBots[String(bot?.id || `index_${index}`)] = cleaned;
  }
  for (const [index, account] of (Array.isArray(settings?.exchangeApiConfig?.multiAccounts) ? settings.exchangeApiConfig.multiAccounts : []).entries()) {
    const cleaned = cleanExchange(account);
    if (cleaned) multiAccounts[String(account?.id || `index_${index}`)] = cleaned;
  }

  const result: LocalCredentialsData = { version: 1 };
  if (exchange) result.exchange = exchange;
  if (Object.keys(telegramBots).length > 0) result.telegramBots = telegramBots;
  if (Object.keys(multiAccounts).length > 0) result.multiAccounts = multiAccounts;
  return result;
}

export function applyLocalCredentials(settings: any, credentials: LocalCredentialsData): void {
  if (!settings || typeof settings !== 'object') return;
  if (credentials.exchange) {
    settings.exchangeApiConfig = {
      ...(settings.exchangeApiConfig || {}),
      ...credentials.exchange
    };
  }

  for (const [index, bot] of (Array.isArray(settings?.telegramBots) ? settings.telegramBots : []).entries()) {
    const stored = credentials.telegramBots?.[String(bot?.id || `index_${index}`)];
    if (stored) Object.assign(bot, stored);
  }
  for (const [index, account] of (Array.isArray(settings?.exchangeApiConfig?.multiAccounts) ? settings.exchangeApiConfig.multiAccounts : []).entries()) {
    const stored = credentials.multiAccounts?.[String(account?.id || `index_${index}`)];
    if (stored) Object.assign(account, stored);
  }
}

export function stripLocalCredentials<T>(settings: T): T {
  const stripped: any = structuredClone(settings);
  if (stripped?.exchangeApiConfig) {
    stripped.exchangeApiConfig.apiKey = '';
    stripped.exchangeApiConfig.apiSecret = '';
    stripped.exchangeApiConfig.password = '';
    for (const account of stripped.exchangeApiConfig.multiAccounts || []) {
      account.apiKey = '';
      account.apiSecret = '';
      account.password = '';
    }
  }
  for (const bot of stripped?.telegramBots || []) {
    bot.botToken = '';
    bot.chatId = '';
  }
  return stripped;
}
