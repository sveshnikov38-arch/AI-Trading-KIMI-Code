/**
 * Telegram & Discord Notification and Bot Command Service
 */
import { formatPricePrecision, formatPriceStr } from '../utils/pricePrecision.ts';

export interface TelegramBotConfig {
  id: string;
  botToken: string;
  chatId: string;
  isEnabled: boolean;
  name?: string;
  muteWatchdog?: boolean;
}

export interface DiscordWebhookConfig {
  id?: string;
  webhookUrl: string;
  isEnabled: boolean;
  name?: string;
}

export interface FormattedSignalParams {
  cleanSymbol: string;
  price: number;
  side: string;
  high: number;
  funding: number;
  trueRsi: number;
  bbStatus: string;
  dropProb: number;
  idealEntryMin: number;
  idealEntryMax: number;
  recentHigh: number;
  recentLow: number;
  exName: string;
  exLink: string;
  aiScore?: number;
  aiRationale?: string;
}

export interface TelegramStatsContext {
  virtualTrades: any[];
  virtualBalance: number;
  startOfDayBalance: number;
  aiKnowledgeBaseCount: number;
  autopilotAggressiveness?: string;
  exchangeConfig?: { isEnabled?: boolean; exchange?: string; apiKey?: string };
  realBalanceUsdt?: number | null;
  realBalanceError?: string | null;
}

export interface TelegramBalanceContext {
  virtualTrades: any[];
  virtualBalance: number;
  startOfDayBalance: number;
}

export interface TelegramPollContext {
  getBots: () => TelegramBotConfig[];
  getGlobalSettings: () => any;
  saveSettings: () => Promise<void> | void;
  compileStats: () => Promise<string>;
  getVirtualBalance: () => string;
  getRealBalance: () => Promise<string>;
  toggleAutopilot: () => string;
}

const lastTelegramUpdateId: Record<string, number> = {};
const lastTelegramErrorTime: Record<string, number> = {};

interface TelegramApiResponse<T = any> {
  ok: boolean;
  result?: T;
  description?: string;
}

class TelegramApiError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly description?: string
  ) {
    super(message);
    this.name = 'TelegramApiError';
  }
}

function normalizeTelegramToken(botToken: string): string {
  return String(botToken || '').replace(/^bot/i, '').trim();
}

function sanitizeTelegramError(error: any, token: string): string {
  const raw = error?.message || String(error || 'Unknown Telegram error');
  const safe = token ? raw.split(token).join('[redacted]') : raw;
  return safe.replace(/https?:\/\/api\.telegram\.org\/bot[^\s/]+/gi, 'https://api.telegram.org/bot[redacted]');
}

async function requestTelegramApi<T = any>(
  botToken: string,
  method: 'getUpdates' | 'deleteWebhook' | 'sendMessage' | 'sendPhoto' | 'answerCallbackQuery',
  options: { body?: unknown; query?: Record<string, string | number>; timeoutMs?: number } = {}
): Promise<TelegramApiResponse<T>> {
  const token = normalizeTelegramToken(botToken);
  if (!token) throw new TelegramApiError('Telegram bot token is required');

  const query = options.query
    ? `?${new URLSearchParams(Object.entries(options.query).map(([key, value]) => [key, String(value)])).toString()}`
    : '';
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), options.timeoutMs ?? 8000);

  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/${method}${query}`, {
      method: options.body === undefined ? 'GET' : 'POST',
      headers: options.body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: controller.signal
    });

    let data: TelegramApiResponse<T>;
    try {
      data = await response.json();
    } catch {
      throw new TelegramApiError(`Telegram returned invalid JSON (HTTP ${response.status})`, response.status);
    }

    if (!response.ok || data?.ok !== true) {
      const description = typeof data?.description === 'string' ? data.description : undefined;
      throw new TelegramApiError(
        description || `Telegram rejected the request (HTTP ${response.status})`,
        response.status,
        description
      );
    }
    return data;
  } catch (error: any) {
    if (error instanceof TelegramApiError) {
      throw new TelegramApiError(sanitizeTelegramError(error, token), error.status, error.description);
    }
    const message = error?.name === 'AbortError'
      ? 'Telegram request timed out'
      : sanitizeTelegramError(error, token);
    throw new TelegramApiError(message);
  } finally {
    clearTimeout(timeoutId);
  }
}

function escapeTelegramHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function getChartImageHtml(symbol: string): string {
  const clean = symbol.replace(/[\/:-]/g, '').replace(/USDT$/i, '').toUpperCase();
  const timestamp = Date.now();
  const tvSymbol = `${clean}USDT`;
  const chartUrl = `https://www.tradingview.com/chart/?symbol=${tvSymbol}&interval=60&theme=dark&_t=${timestamp}`;
  return `<a href="${chartUrl}">&#8205;</a>`;
}

export interface TelegramDeliveryResult {
  attempted: number;
  sent: number;
  failed: number;
  skipped: number;
  errors: string[];
}

export async function sendTelegramMessage(
  text: string,
  photoUrl?: string,
  configProvider?: {
    getBots: () => TelegramBotConfig[];
    getDiscordWebhooks?: () => DiscordWebhookConfig[];
  }
): Promise<TelegramDeliveryResult> {
  const result: TelegramDeliveryResult = { attempted: 0, sent: 0, failed: 0, skipped: 0, errors: [] };
  try {
    const activeBots = (configProvider ? configProvider.getBots() : []).filter(
      b => b && b.isEnabled && b.botToken && b.chatId
    );
    const activeDiscord = (configProvider?.getDiscordWebhooks ? configProvider.getDiscordWebhooks() : []).filter(
      w => w && w.isEnabled && w.webhookUrl
    );

    for (const bot of activeBots) {
      if (bot.muteWatchdog && text.toLowerCase().includes('watchdog')) {
        result.skipped++;
        continue;
      }
      result.attempted++;
      try {
        if (photoUrl) {
          await requestTelegramApi(bot.botToken, 'sendPhoto', {
            body: { chat_id: bot.chatId, photo: photoUrl, caption: text, parse_mode: 'HTML' }
          });
        } else {
          await requestTelegramApi(bot.botToken, 'sendMessage', {
            body: { chat_id: bot.chatId, text, parse_mode: 'HTML' }
          });
        }
        result.sent++;
      } catch (e: any) {
        result.failed++;
        const message = e?.message || String(e);
        result.errors.push(message);
        if (message.includes('fetch failed')) {
          console.warn(`[TELEGRAM] Failed to send telegram message to bot ${bot.name || bot.id}: network fetch failed`);
        } else {
          console.warn(`[TELEGRAM] Failed to send telegram message to bot ${bot.name || bot.id}:`, message);
        }
      }
    }

    for (const webhook of activeDiscord) {
      result.attempted++;
      try {
        const discordText = text
          .replace(/<b>/g, '**')
          .replace(/<\/b>/g, '**')
          .replace(/<i>/g, '*')
          .replace(/<\/i>/g, '*')
          .replace(/<a href="(.*?)">(.*?)<\/a>/g, '[$2]($1)');
        const response = await fetch(webhook.webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: discordText })
        });
        if (!response.ok) throw new Error(`Discord rejected the request (HTTP ${response.status})`);
        result.sent++;
      } catch (err: any) {
        result.failed++;
        const message = err?.message || String(err);
        result.errors.push(message);
        if (message.includes('fetch failed')) {
          console.warn('[DISCORD] Failed to send discord msg: network fetch failed');
        } else {
          console.warn('[DISCORD] Failed to send discord msg:', message);
        }
      }
    }
  } catch (outerErr: any) {
    const message = outerErr?.message || String(outerErr);
    result.errors.push(message);
    console.warn('[TELEGRAM DISPATCH] Outer error:', message);
  }
  return result;
}

export function formatTelegramSignal(params: FormattedSignalParams): string {
  const {
    cleanSymbol, price, side, high, funding, trueRsi, bbStatus, dropProb,
    idealEntryMin, idealEntryMax, recentHigh, recentLow, exName, exLink, aiScore, aiRationale
  } = params;

  const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
  const baseCoin = cleanSymbol.replace('USDT', '').replace(':USDT', '');
  const isShort = side.includes('SELL') || side.includes('SHORT');
  const positionText = isShort ? 'ШОРТ🔻' : 'ЛОНГ🟢';
  const bollText = bbStatus === 'OVERBOUGHT' ? 'выше верхней полосы' : bbStatus === 'OVERSOLD' ? 'ниже нижней полосы' : 'внутри полос';

  const formatPrice = (value: number) => {
    if (!isFiniteNumber(value)) return '—';
    if (value === 0) return '0.00';
    if (Math.abs(value) < 1) return formatPriceStr(value);
    if (Math.abs(value) < 10) return value.toFixed(3);
    return value.toFixed(2);
  };

  const pad = (value: number) => String(value).padStart(2, '0');
  const now = new Date();
  const localTime = new Date(now.getTime() + 3 * 3600000);
  const timeStr = `${pad(localTime.getUTCHours())}:${pad(localTime.getUTCMinutes())}:${pad(localTime.getUTCSeconds())}`;
  const chartHtml = getChartImageHtml(cleanSymbol);

  let text = `${chartHtml}<b>Информационный торговый сигнал</b>\n\n`;
  text += `Инструмент: <b>${escapeTelegramHtml(baseCoin)}</b>\n`;
  text += `Направление: <b>${positionText}</b>\n`;
  text += `Текущая цена: <b>$${formatPrice(price)}</b>\n\n`;
  text += `📊 <b>Контекст сигнала:</b>\n`;
  if (isFiniteNumber(high)) text += `• Макс. цена 24ч: $${formatPrice(high)}\n`;
  if (isFiniteNumber(funding)) text += `• Фандинг: ${(funding * 100).toFixed(4)}%\n`;
  if (isFiniteNumber(trueRsi)) {
    text += `• RSI: ${trueRsi.toFixed(2)} ${trueRsi > 70 ? '(перекупленность)' : trueRsi < 30 ? '(перепроданность)' : '(нейтрально)'}\n`;
  }
  text += `• BOLL: ${bollText}\n`;
  if (isFiniteNumber(aiScore)) text += `• Оценка ИИ: ${aiScore.toFixed(1)}\n`;
  if (aiRationale) text += `• Комментарий ИИ: ${escapeTelegramHtml(aiRationale)}\n`;
  if (isFiniteNumber(dropProb) && dropProb >= 0 && dropProb <= 100) {
    text += `• Модельная оценка ${isShort ? 'падения' : 'роста'}: ~${Math.round(dropProb)}%\n`;
  }

  if (isFiniteNumber(idealEntryMin) && isFiniteNumber(idealEntryMax) && idealEntryMin > 0 && idealEntryMax > 0) {
    const entryMin = Math.min(idealEntryMin, idealEntryMax);
    const entryMax = Math.max(idealEntryMin, idealEntryMax);
    const smartLimitTarget = formatPricePrecision((entryMin + entryMax) / 2);
    text += `\n🎯 Расчётная зона входа: <b>$${formatPrice(entryMin)} — $${formatPrice(entryMax)}</b>\n`;
    text += `Ориентир лимитного входа: $${formatPriceStr(smartLimitTarget)}`;
    if (isFiniteNumber(price) && price > 0 && isFiniteNumber(smartLimitTarget)) {
      const smartLimitDistPct = Math.abs((smartLimitTarget - price) / price * 100).toFixed(2);
      text += ` (${smartLimitDistPct}% от текущей цены)`;
    }
    text += '\n';
  }

  if (isFiniteNumber(recentHigh) || isFiniteNumber(recentLow)) {
    text += `\n📊 <b>Наблюдаемые зоны:</b>\n`;
    if (isFiniteNumber(recentHigh)) text += `• Сопротивление: $${formatPrice(recentHigh)}\n`;
    if (isFiniteNumber(recentLow)) text += `• Поддержка: $${formatPrice(recentLow)}\n`;
  }

  text += `\n<i>Это уведомление о сигнале, а не подтверждение ордера. Плечо, риск, SL/TP и выходы определяются актуальной конфигурацией, риск-ограничениями и решением COMMITTEE.</i>\n`;
  text += `🔗 <a href="${escapeTelegramHtml(exLink)}">Открыть на ${escapeTelegramHtml(exName || 'WEEX')}</a>\n`;
  text += `⏱ ${timeStr} (UTC+3)`;

  return text;
}

export function sendFormattedTelegramSignal(
  params: FormattedSignalParams,
  sendFn: (text: string) => any
): any {
  const text = formatTelegramSignal(params);
  return sendFn(text);
}

interface TelegramSignalSettings {
  telegramSignalNotificationsEnabled?: boolean;
  telegramSignalMinScore?: number;
}

export function createTelegramSignalNotifier(
  send: (params: FormattedSignalParams) => any,
  getExchangeLink: (symbol: string) => string
) {
  let initialized = false;
  const lastSentAt = new Map<string, number>();
  const cooldownMs = 15 * 60 * 1000;
  const retentionMs = 24 * 60 * 60 * 1000;
  const finite = (value: unknown, fallback: number) => typeof value === 'number' && Number.isFinite(value) ? value : fallback;

  return async function notify(signals: any[], settings: TelegramSignalSettings, now = Date.now()): Promise<{ primed: boolean; sent: number }> {
    if (settings.telegramSignalNotificationsEnabled !== true) {
      initialized = false;
      lastSentAt.clear();
      return { primed: false, sent: 0 };
    }

    const minScore = Math.min(95, Math.max(50, finite(settings.telegramSignalMinScore, 80)));
    const eligible = (Array.isArray(signals) ? signals : [])
      .filter(signal => {
        const side = signal?.signal || signal?.side;
        const score = finite(signal?.aiScore, finite(signal?.score, 0));
        return (side === 'LONG' || side === 'SHORT') && score >= minScore && finite(signal?.price, 0) > 0;
      })
      .sort((a, b) => finite(b.aiScore, finite(b.score, 0)) - finite(a.aiScore, finite(a.score, 0)));

    const keyFor = (signal: any) => `${signal.symbol}:${signal.signal || signal.side}`;
    if (!initialized) {
      initialized = true;
      for (const signal of eligible) lastSentAt.set(keyFor(signal), now);
      return { primed: true, sent: 0 };
    }

    for (const [key, timestamp] of lastSentAt) {
      if (now - timestamp > retentionMs) lastSentAt.delete(key);
    }

    let sent = 0;
    for (const signal of eligible) {
      if (sent >= 3) break;
      const key = keyFor(signal);
      if (now - (lastSentAt.get(key) || 0) < cooldownMs) continue;

      const price = signal.price;
      const target = finite(signal.smartLimitTarget, price);
      try {
        const delivery = await send({
          cleanSymbol: signal.symbol,
          price,
          side: signal.signal || signal.side,
          high: finite(signal.high24h, price),
          funding: finite(signal.funding, 0),
          trueRsi: finite(signal.rsi, finite(signal.indicators?.rsi1h, 50)),
          bbStatus: signal.bbStatus || 'UNKNOWN',
          dropProb: finite(signal.dropProb, Number.NaN),
          idealEntryMin: target,
          idealEntryMax: target,
          recentHigh: finite(signal.high24h, price),
          recentLow: finite(signal.low24h, price),
          exName: 'WEEX',
          exLink: getExchangeLink(signal.symbol),
          aiScore: finite(signal.aiScore, finite(signal.score, 0)),
          aiRationale: signal.patternName || signal.matchedPattern || signal.type
        });
        if (delivery?.failed > 0) continue;
        lastSentAt.set(key, now);
        sent++;
      } catch {}
    }
    return { primed: false, sent };
  };
}

export function getVirtualBalanceText(ctx: TelegramBalanceContext): string {
  const openTrades = (ctx.virtualTrades || []).filter(t => t.status === 'OPEN');
  const dailyChangePercent = ctx.startOfDayBalance > 0
    ? ((ctx.virtualBalance - ctx.startOfDayBalance) / ctx.startOfDayBalance) * 100
    : 0;
  const dailyChangeUsd = ctx.virtualBalance - ctx.startOfDayBalance;
  
  return `💵 <b>ВИРТУАЛЬНЫЙ БАЛАНС</b>\n\n` +
         `• Текущий баланс: <b>$${ctx.virtualBalance.toFixed(2)} USDT</b>\n` +
         `• Старт дня: <code>$${ctx.startOfDayBalance.toFixed(2)} USDT</code>\n` +
         `• Суточный PnL: <b>${dailyChangeUsd >= 0 ? '+' : ''}$${dailyChangeUsd.toFixed(2)} USDT</b> (${dailyChangePercent >= 0 ? '+' : ''}${dailyChangePercent.toFixed(2)}%)\n` +
         `• Открытых позиций: <b>${openTrades.length}</b>`;
}

export async function compileTelegramStats(ctx: TelegramStatsContext): Promise<string> {
  const openTrades = (ctx.virtualTrades || []).filter(t => t.status === 'OPEN');
  const closedTrades = (ctx.virtualTrades || []).filter(t => t.status === 'CLOSED');
  const closedTradesWithNet = closedTrades.filter(t => typeof t.pnl === 'number' && Number.isFinite(t.pnl));
  const excludedMissingNet = closedTrades.length - closedTradesWithNet.length;

  let totalClosedPnl = 0;
  let profitableCount = 0;
  for (const trade of closedTradesWithNet) {
    totalClosedPnl += trade.pnl;
    if (trade.pnl > 0) profitableCount++;
  }
  const winRate = closedTradesWithNet.length > 0 ? (profitableCount / closedTradesWithNet.length) * 100 : 0;
  
  const dailyChangePercent = ctx.startOfDayBalance > 0
    ? ((ctx.virtualBalance - ctx.startOfDayBalance) / ctx.startOfDayBalance) * 100
    : 0;
  const dailyChangeUsd = ctx.virtualBalance - ctx.startOfDayBalance;

  let realBalanceText = 'Не подключен';
  if (typeof ctx.realBalanceUsdt === 'number' && Number.isFinite(ctx.realBalanceUsdt)) {
    realBalanceText = `<b>${ctx.realBalanceUsdt.toFixed(2)} USDT</b>`;
  } else if (ctx.realBalanceError) {
    realBalanceText = `Ошибка (${escapeTelegramHtml(ctx.realBalanceError)})`;
  }

  let text = `📊 <b>СТАТИСТИКА ТОРГОВОГО ИИ-АГЕНТА</b>\n\n`;
  text += `⚙️ <b>Режим работы:</b>\n`;
  text += `• Биржа: <b>${(ctx.exchangeConfig?.exchange || 'WEEX').toUpperCase()}</b>\n`;
  text += `• База знаний ИИ: <b>${ctx.aiKnowledgeBaseCount} правил</b>\n`;
  const aggLabels: Record<string, string> = {
    'conservative': 'КОНСЕРВАТИВНЫЙ (Абсолютная безопасность) 🛡️',
    'moderate': 'УМЕРЕННЫЙ (Умный поиск прибыли) ⚖️',
    'aggressive': 'АГРЕССИВНЫЙ (Максимальный объём сделок) 🔥'
  };
  const aggLabel = aggLabels[ctx.autopilotAggressiveness || 'conservative'] || 'КОНСЕРВАТИВНЫЙ';
  text += `• Уровень агрессивности: <b>${aggLabel}</b>\n`;
  text += `• Интеграция биржи: <b>${ctx.exchangeConfig && ctx.exchangeConfig.isEnabled ? 'ВКЛЮЧЕНА 🟢' : 'ВЫКЛЮЧЕНА 🔴'}</b>\n`;
  text += `• <i>Этот статус не означает разрешение REAL-ордеров: REAL включается отдельно и ограничен серверными guard.</i>\n\n`;
  
  text += `💰 <b>Балансы:</b>\n`;
  text += `• Виртуальный баланс: <b>$${ctx.virtualBalance.toFixed(2)} USDT</b>\n`;
  text += `• Суточный PnL (вирт): <b>${dailyChangePercent >= 0 ? '+' : ''}${dailyChangePercent.toFixed(2)}%</b> (${dailyChangeUsd >= 0 ? '+' : ''}$${dailyChangeUsd.toFixed(2)})\n`;
  text += `• Баланс на бирже: ${realBalanceText}\n\n`;
  
  text += `📈 <b>PAPER-сделки:</b>\n`;
  text += `• Активные позиции: <b>${openTrades.length}</b>\n`;
  text += `• Закрытые сделки: <b>${closedTrades.length}</b>\n`;
  text += `• С записанным NET: <b>${closedTradesWithNet.length}</b>\n`;
  text += `• Исключено без корректного NET: <b>${excludedMissingNet}</b>\n`;
  text += `• Win Rate по NET: <b>${winRate.toFixed(1)}%</b>\n`;
  text += `• Суммарный NET после издержек: <b>${totalClosedPnl >= 0 ? '+' : ''}$${totalClosedPnl.toFixed(2)} USDT</b>\n\n`;
  
  text += `📋 <b>Активные позиции:</b>\n`;
  if (openTrades.length === 0) {
    text += '• <i>Нет открытых позиций в данный момент</i>';
  } else {
    for (const trade of openTrades) {
      const curPrice = typeof trade.currentPrice === 'number' && Number.isFinite(trade.currentPrice) ? trade.currentPrice : trade.entryPrice;
      const leverage = typeof trade.leverage === 'number' && Number.isFinite(trade.leverage) ? trade.leverage : 1;
      const pnlPct = trade.side === 'SHORT'
        ? ((trade.entryPrice - curPrice) / trade.entryPrice) * 100 * leverage
        : ((curPrice - trade.entryPrice) / trade.entryPrice) * 100 * leverage;

      const pnlUsd = trade.amount * (pnlPct / 100);
      text += `• <b>${escapeTelegramHtml(trade.symbol.replace(/[\/:]/g, ''))}</b> (${trade.side} ${leverage}x)\n`;
      text += `  Вход: $${formatPriceStr(trade.entryPrice)} → Тек: $${formatPriceStr(curPrice)}\n`;
      text += `  Оценочный Gross PnL (без издержек): <b>${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(2)}%</b> (${pnlUsd >= 0 ? '+' : ''}$${pnlUsd.toFixed(2)})\n`;
    }
  }

  return text;
}

export function toggleRealAutopilotText(config: any): string {
  if (!config) {
    return '❌ <b>АВТОПИЛОТ</b>\n\nНе удалось загрузить конфигурацию.';
  }

  return `🤖 <b>ТОРГОВЫЙ АВТОПИЛОТ — ТОЛЬКО СТАТУС</b>\n\n` +
         `Интеграция биржи: <b>${config.isEnabled ? 'ВКЛЮЧЕНА 🟢' : 'ВЫКЛЮЧЕНА 🔴'}</b>\n` +
         `Биржа: <b>${escapeTelegramHtml((config.exchange || 'WEEX').toUpperCase())}</b>\n\n` +
         `Telegram не меняет интеграцию, PAPER/REAL и не разрешает реальные ордера. ` +
         `Используйте подтверждённый контур веб-панели: Настройки → Интеграции; REAL включается отдельно с явным подтверждением и серверными guard.`;
}

export async function fetchTelegramChatId(botToken: string): Promise<{ success: boolean; chatId?: string; name?: string; error?: string }> {
  if (!normalizeTelegramToken(botToken)) return { success: false, error: 'botToken is required' };
  try {
    const data = await requestTelegramApi<any[]>(botToken, 'getUpdates', { timeoutMs: 8000 });
    if (!Array.isArray(data.result) || data.result.length === 0) {
      return { success: false, error: 'Ожидание... Напишите вашему боту любое сообщение (например, /start) в Telegram.' };
    }

    const lastUpdate = [...data.result].reverse().find((update: any) => update.message?.chat);
    if (!lastUpdate) {
      return { success: false, error: 'Чат не найден. Убедитесь, что вы написали боту.' };
    }

    const chatId = lastUpdate.message.chat.id.toString();
    const name = lastUpdate.message.chat.username || lastUpdate.message.chat.first_name || 'My Chat';
    return { success: true, chatId, name };
  } catch (error: any) {
    return { success: false, error: sanitizeTelegramError(error, normalizeTelegramToken(botToken)) };
  }
}

export async function sendTelegramTestMessage(botToken: string, chatId: string): Promise<{ success: boolean; error?: string }> {
  if (!normalizeTelegramToken(botToken) || !String(chatId || '').trim()) {
    return { success: false, error: 'botToken and chatId are required' };
  }
  try {
    await requestTelegramApi(botToken, 'sendMessage', {
      body: {
        chat_id: chatId,
        text: '✅ <b>Test Connection Successful!</b>\nCrypto Multi-Pattern Trading Simulator is connected.',
        parse_mode: 'HTML'
      }
    });
    return { success: true };
  } catch (error: any) {
    return { success: false, error: sanitizeTelegramError(error, normalizeTelegramToken(botToken)) };
  }
}

export async function pollTelegramUpdates(pollCtx: TelegramPollContext): Promise<void> {
  const activeBots = (pollCtx.getBots() || []).filter(b => b && b.isEnabled && b.botToken && b.chatId);
  if (activeBots.length === 0) return;

  const replyKeyboard = {
    keyboard: [
      [{ text: "📊 Статистика" }, { text: "💵 Виртуальный баланс" }],
      [{ text: "🔄 Реальный баланс" }, { text: "🤖 Автопилот: Статус" }],
      [{ text: "⚙️ Режим агрессивности" }]
    ],
    resize_keyboard: true,
    one_time_keyboard: false
  };

  for (const bot of activeBots) {
    try {
      const botIdKey = `tg_offset_${bot.id}`;
      const offset = lastTelegramUpdateId[botIdKey] || 0;
      let data: TelegramApiResponse<any[]>;
      try {
        data = await requestTelegramApi<any[]>(bot.botToken, 'getUpdates', {
          query: { timeout: 0, limit: 10, ...(offset ? { offset } : {}) },
          timeoutMs: 8000
        });
      } catch (error: any) {
        const description = String(error?.description || error?.message || '').toLowerCase();
        if (error?.status === 409 || description.includes('webhook')) {
          console.log(`[TELEGRAM] Webhook conflict detected on getUpdates for bot ${bot.name || bot.id}. Sending deleteWebhook...`);
          try {
            await requestTelegramApi(bot.botToken, 'deleteWebhook', { timeoutMs: 5000 });
          } catch (deleteError: any) {
            console.warn(`[TELEGRAM] deleteWebhook failed for bot ${bot.name || bot.id}: ${sanitizeTelegramError(deleteError, normalizeTelegramToken(bot.botToken))}`);
          }
          continue;
        }
        throw error;
      }
      if (!Array.isArray(data.result)) continue;

      for (const update of data.result) {
        const updateId = update.update_id;
        lastTelegramUpdateId[botIdKey] = updateId + 1;

        let chatId = '';
        let text = '';
        let callbackQueryId = '';
        let isCallback = false;

        if (update.message && update.message.text) {
          chatId = update.message.chat.id.toString();
          text = update.message.text.trim().toLowerCase();
        } else if (update.callback_query && update.callback_query.message) {
          chatId = update.callback_query.message.chat.id.toString();
          text = (update.callback_query.data || '').trim().toLowerCase();
          callbackQueryId = update.callback_query.id;
          isCallback = true;
        }

        if (!chatId) continue;
        if (chatId.trim() !== bot.chatId.trim()) continue;

        if (isCallback && callbackQueryId) {
          try {
            await requestTelegramApi(bot.botToken, 'answerCallbackQuery', {
              body: { callback_query_id: callbackQueryId }
            });
          } catch (callbackError: any) {
            console.warn(`[TELEGRAM] answerCallbackQuery failed for bot ${bot.name || bot.id}: ${sanitizeTelegramError(callbackError, normalizeTelegramToken(bot.botToken))}`);
          }
        }

        if (text.startsWith('/start') || text.startsWith('/help') || text.startsWith('/menu')) {
          const helpMessage = `👋 <b>Привет! Я Торговый ИИ-агент.</b>\n\n` +
            `По умолчанию я отправляю торговые сигналы и автоматические уведомления прямо в этот чат.\n\n` +
            `Используйте встроенное интерактивное меню или кнопки на клавиатуре для быстрого управления:`;
            
          await requestTelegramApi(bot.botToken, 'sendMessage', {
            body: {
              chat_id: chatId,
              text: helpMessage,
              parse_mode: 'HTML',
              reply_markup: replyKeyboard
            }
          });
        } else {
          let replyText = '';
          let customReplyMarkup: any = replyKeyboard;

          if (text.includes('статистика') || text.startsWith('/stats') || text.startsWith('/status')) {
            replyText = await pollCtx.compileStats();
          } else if (text.includes('виртуальный') || text.startsWith('/virtual_balance')) {
            replyText = pollCtx.getVirtualBalance();
          } else if (text.includes('реальный') || text.startsWith('/real_balance')) {
            replyText = await pollCtx.getRealBalance();
          } else if (text.includes('автопилот') || text.startsWith('/autopilot')) {
            replyText = pollCtx.toggleAutopilot();
          } else if (text.includes('агрессивность') || text.startsWith('/aggressiveness')) {
            const settings = pollCtx.getGlobalSettings();
            const currentAgg = settings.autopilotAggressiveness || 'conservative';
            const aggEmojiMap: Record<string, string> = {
              'conservative': '🛡️ Консервативный',
              'moderate': '⚖️ Умеренный',
              'aggressive': '🔥 Агрессивный'
            };
            replyText = `⚙️ <b>КОМПРОМИСС АКТИВНОСТИ И РИСКА</b>\n\n` +
                        `ИИ-агент подстраивает фильтры, частоту входов и объёмы сделок под ваш аппетит к риску.\n\n` +
                        `Текущий уровень: <b>${aggEmojiMap[currentAgg]}</b>\n\n` +
                        `Выберите уровень агрессивности и доходности для торговли:`;

            customReplyMarkup = {
              inline_keyboard: [
                [
                  { text: "🛡️ Консервативный", callback_data: "/set_agg_conservative" },
                  { text: "⚖️ Умеренный", callback_data: "/set_agg_moderate" }
                ],
                [
                  { text: "🔥 Агрессивный", callback_data: "/set_agg_aggressive" }
                ]
              ]
            };
          } else if (text.startsWith('/set_agg_')) {
            const newAgg = text.replace('/set_agg_', '') as 'conservative' | 'moderate' | 'aggressive';
            if (['conservative', 'moderate', 'aggressive'].includes(newAgg)) {
              const settings = pollCtx.getGlobalSettings();
              const previousAgg = settings.autopilotAggressiveness || 'conservative';
              settings.autopilotAggressiveness = newAgg;

              const aggEmojiMap: Record<string, string> = {
                'conservative': '🛡️ Консервативный (Максимальная защита баланса)',
                'moderate': '⚖️ Умеренный (Сбалансированная прибыль и риски)',
                'aggressive': '🔥 Агрессивный (Максимальное число сделок и объёмы)'
              };

              try {
                await pollCtx.saveSettings();
                replyText = `✅ <b>Уровень агрессивности сохранён!</b>\n\n` +
                            `Новый режим: <b>${aggEmojiMap[newAgg]}</b>\n\n` +
                            `Последующие сигналы будут использовать выбранную настройку в рамках действующих риск-ограничений.`;
              } catch {
                settings.autopilotAggressiveness = previousAgg;
                replyText = '❌ <b>Настройка не сохранена.</b>\n\nЗапись конфигурации завершилась ошибкой. Предыдущий уровень восстановлен; повторите команду позже или используйте веб-панель.';
              }
            }
          }

          if (replyText) {
            await requestTelegramApi(bot.botToken, 'sendMessage', {
              body: {
                chat_id: chatId,
                text: replyText,
                parse_mode: 'HTML',
                reply_markup: customReplyMarkup
              }
            });
          }
        }
      }
    } catch (err: any) {
      const now = Date.now();
      const botId = bot.id || 'unknown';
      const lastErrTime = lastTelegramErrorTime[botId] || 0;
      const isNetworkIssue = err?.message?.includes('fetch failed') || err?.name === 'AbortError' || err?.message?.includes('aborted') || err?.message?.includes('timed out');
      if (isNetworkIssue) {
        if (now - lastErrTime > 15 * 60 * 1000) {
          console.log(`[TELEGRAM POLLING] Bot: ${bot.name || botId} temporary network timeout or offline issue. Retrying silently in next intervals...`);
          lastTelegramErrorTime[botId] = now;
        }
      } else {
        if (now - lastErrTime > 5 * 60 * 1000) {
          console.log(`[TELEGRAM POLLING ERR] Bot: ${bot.name || botId}:`, err?.message || err);
          lastTelegramErrorTime[botId] = now;
        }
      }
    }
  }
}
