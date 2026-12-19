// Централизованный клиент для новых/будущих API-вызовов.
// Существующие разрозненные fetch(...) по всему приложению пока НЕ переводятся на этот клиент — 
// это отдельная задача, требующая аккуратной замены всех ~108 мест с проверкой каждого.
const API_ACCESS_KEY = (import.meta as any).env?.VITE_API_ACCESS_KEY || '';

export async function apiFetch(url: string, options: RequestInit = {}): Promise<Response> {
  const headers: HeadersInit = {
    ...(options.headers || {}),
    ...(API_ACCESS_KEY ? { 'X-API-Key': API_ACCESS_KEY } : {})
  };
  return fetch(url, { ...options, headers });
}

export interface ExchangeConnectionTestInput {
  exchange: string;
  apiKey: string;
  apiSecret: string;
  password?: string;
}

export interface ExchangeConnectionTestResult {
  success: boolean;
  message?: string;
  error?: string;
}

const BACKEND_UNAVAILABLE_ERROR =
  'Не удалось связаться с backend предпросмотра. Проверка WEEX не выполнена. Проверьте, что предпросмотр запущен, и повторите.';

/**
 * Проверяет API WEEX, не принимая HTML/прокси-страницу за ответ биржевого endpoint.
 * Credentials используются только в теле запроса и не попадают в сообщения об ошибках.
 */
export async function testExchangeApiConnection(
  input: ExchangeConnectionTestInput,
  fetcher: typeof apiFetch = apiFetch
): Promise<ExchangeConnectionTestResult> {
  let res: Response;
  try {
    res = await fetcher('/api/settings/exchange/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        exchange: input.exchange,
        apiKey: input.apiKey,
        apiSecret: input.apiSecret,
        password: input.password
      })
    });
  } catch {
    return { success: false, error: BACKEND_UNAVAILABLE_ERROR };
  }

  const httpStatus = `HTTP ${res.status}`;
  let body: string;
  try {
    body = await res.text();
  } catch {
    return { success: false, error: BACKEND_UNAVAILABLE_ERROR };
  }

  const contentType = res.headers.get('content-type') || '';
  const isJsonContentType = /(?:application\/json|\+json)(?:\s*;|\s*$)/i.test(contentType);
  if (!isJsonContentType) {
    const isHtml = /^\s*(?:<!doctype\s+html|<html[\s>])/i.test(body) || /text\/html/i.test(contentType);
    return {
      success: false,
      error: isHtml
        ? `Backend вернул HTML-страницу вместо ответа API (${httpStatus}). Проверка WEEX не выполнена. Перезапустите предпросмотр; если ошибка повторится, требуется проверить маршрутизацию backend/прокси.`
        : `Backend вернул ответ не в формате JSON (${httpStatus}). Проверка WEEX не выполнена.`
    };
  }

  let data: any;
  try {
    data = body.trim() ? JSON.parse(body) : null;
  } catch {
    return {
      success: false,
      error: `Backend вернул повреждённый JSON (${httpStatus}). Проверка WEEX не выполнена.`
    };
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return {
      success: false,
      error: `Backend вернул некорректный JSON-ответ (${httpStatus}). Проверка WEEX не выполнена.`
    };
  }

  const serverError = typeof data.error === 'string' && data.error.trim()
    ? data.error
    : '';
  if (!res.ok) {
    return {
      success: false,
      error: serverError || `Backend отклонил запрос (${httpStatus}). Проверка WEEX не выполнена.`
    };
  }
  if (data.success === true) {
    return {
      success: true,
      message: typeof data.message === 'string' ? data.message : 'Успешное подключение к бирже'
    };
  }

  return {
    success: false,
    error: serverError || `Backend не вернул результат проверки подключения (${httpStatus}).`
  };
}
