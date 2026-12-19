import { describe, expect, it, vi } from 'vitest';
import { testExchangeApiConnection } from './apiClient';

const input = {
  exchange: 'weex',
  apiKey: 'test-key',
  apiSecret: 'test-secret',
  password: 'test-passphrase'
};

const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8' }
});

describe('testExchangeApiConnection', () => {
  it('preserves a JSON validation error from the backend', async () => {
    const error = 'Для WEEX необходимо указать API Key, API Secret и Passphrase';
    const fetcher = vi.fn().mockResolvedValue(jsonResponse({ success: false, error }, 400));

    const result = await testExchangeApiConnection(input, fetcher);

    expect(result).toEqual({ success: false, error });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, options] = fetcher.mock.calls[0];
    expect(url).toBe('/api/settings/exchange/test');
    expect(options.method).toBe('POST');
    expect(JSON.parse(options.body)).toEqual(input);
  });

  it.each([200, 502])('rejects an HTML page instead of treating it as JSON (HTTP %i)', async (status) => {
    const fetcher = vi.fn().mockResolvedValue(new Response('<!DOCTYPE html><html><body>Proxy page</body></html>', {
      status,
      headers: { 'Content-Type': 'text/html; charset=utf-8' }
    }));

    const result = await testExchangeApiConnection(input, fetcher);

    expect(result.success).toBe(false);
    expect(result.error).toContain('HTML-страницу вместо ответа API');
    expect(result.error).toContain(`HTTP ${status}`);
    expect(result.error).toContain('Проверка WEEX не выполнена');
    expect(result.error).not.toContain('Unexpected token');
  });

  it('rejects malformed JSON without exposing a parser exception', async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response('{"success":', {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    }));

    const result = await testExchangeApiConnection(input, fetcher);

    expect(result.success).toBe(false);
    expect(result.error).toContain('повреждённый JSON');
    expect(result.error).not.toContain('Unexpected end');
  });

  it('reports a network failure as backend unavailability', async () => {
    const fetcher = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));

    const result = await testExchangeApiConnection(input, fetcher);

    expect(result.success).toBe(false);
    expect(result.error).toContain('Не удалось связаться с backend предпросмотра');
    expect(result.error).toContain('Проверка WEEX не выполнена');
  });

  it('preserves an exchange error returned as JSON with HTTP 200', async () => {
    const fetcher = vi.fn().mockResolvedValue(jsonResponse({
      success: false,
      error: 'Тестовая ошибка биржи'
    }));

    const result = await testExchangeApiConnection(input, fetcher);

    expect(result).toEqual({ success: false, error: 'Тестовая ошибка биржи' });
  });

  it('accepts only an explicit successful JSON result', async () => {
    const fetcher = vi.fn().mockResolvedValue(jsonResponse({
      success: true,
      message: 'Успешное подключение к бирже'
    }));

    const result = await testExchangeApiConnection(input, fetcher);

    expect(result).toEqual({ success: true, message: 'Успешное подключение к бирже' });
  });

  it('rejects a syntactically valid JSON value without a result object', async () => {
    const fetcher = vi.fn().mockResolvedValue(jsonResponse(null));

    const result = await testExchangeApiConnection(input, fetcher);

    expect(result.success).toBe(false);
    expect(result.error).toContain('некорректный JSON-ответ');
  });
});
