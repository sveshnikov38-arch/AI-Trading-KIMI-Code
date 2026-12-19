export interface WeexChartCandle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  value: number;
}

const WEEX_PUBLIC_KLINES_URL = 'https://api-contract.weex.com/capi/v3/market/klines';
const CHART_TIMEFRAMES = new Set(['1m', '5m', '15m', '1h', '4h', '1d']);
const THOUSAND_MULTIPLIER_BASES = new Set(['PEPE', 'BONK', 'SHIB', 'FLOKI']);

export function normalizeWeexContractSymbol(symbol: string): string {
  let compact = String(symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (compact.endsWith('USDTUSDT')) compact = compact.slice(0, -4);
  if (!compact.endsWith('USDT')) compact += 'USDT';

  const base = compact.slice(0, -4);
  if (THOUSAND_MULTIPLIER_BASES.has(base)) {
    compact = `1000${compact}`;
  }
  if (!/^[A-Z0-9]+USDT$/.test(compact)) {
    throw new Error('Некорректный символ контракта WEEX');
  }
  return compact;
}

export function parseWeexKlines(payload: unknown): WeexChartCandle[] {
  const rows = Array.isArray(payload)
    ? payload
    : (payload && typeof payload === 'object' && Array.isArray((payload as any).data)
      ? (payload as any).data
      : null);

  if (!rows) throw new Error('WEEX вернул неподдерживаемый формат свечей');

  const unique = new Map<number, WeexChartCandle>();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 6) continue;
    const rawTime = Number(row[0]);
    const open = Number(row[1]);
    const high = Number(row[2]);
    const low = Number(row[3]);
    const close = Number(row[4]);
    const value = Number(row[5]);
    if (![rawTime, open, high, low, close, value].every(Number.isFinite)) continue;
    if (rawTime <= 0 || open <= 0 || high <= 0 || low <= 0 || close <= 0 || value < 0 || high < low) continue;

    const time = Math.floor(rawTime >= 100_000_000_000 ? rawTime / 1000 : rawTime);
    unique.set(time, { time, open, high, low, close, value });
  }

  return Array.from(unique.values()).sort((a, b) => a.time - b.time);
}

export async function fetchWeexPublicCandles(
  symbol: string,
  timeframe: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch
): Promise<WeexChartCandle[]> {
  const interval = CHART_TIMEFRAMES.has(timeframe) ? timeframe : '15m';
  const params = new URLSearchParams({
    symbol: normalizeWeexContractSymbol(symbol),
    interval,
    limit: '100'
  });

  // Публичные OHLCV: без ключей, cookies, авторизации и пользовательских заголовков.
  const response = await fetchImpl(`${WEEX_PUBLIC_KLINES_URL}?${params.toString()}`, {
    method: 'GET',
    signal,
    credentials: 'omit',
    cache: 'no-store'
  });
  if (!response.ok) throw new Error(`WEEX public API: HTTP ${response.status}`);

  const payload = await response.json();
  return parseWeexKlines(payload);
}
