import { describe, expect, it } from 'vitest';
import { extractTmaInitData, InitDataError, validateInitData } from '../../src/auth/miniapp';

async function signInitData(fields: Record<string, string>, botToken: string): Promise<string> {
  const enc = new TextEncoder();
  const dataCheckString = Object.entries(fields)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');

  const secretKey = await crypto.subtle.importKey(
    'raw',
    enc.encode('WebAppData'),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const secretBytes = await crypto.subtle.sign('HMAC', secretKey, enc.encode(botToken));
  const dataKey = await crypto.subtle.importKey(
    'raw',
    secretBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', dataKey, enc.encode(dataCheckString));
  const hash = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');

  const params = new URLSearchParams({ ...fields, hash });
  return params.toString();
}

describe('miniapp initData auth', () => {
  const token = '123456:test-bot-token';
  const now = 1_750_000_000;

  it('validates authentic initData', async () => {
    const initData = await signInitData(
      {
        auth_date: String(now - 30),
        user: JSON.stringify({ id: 4242, first_name: 'Alice', username: 'alice' }),
        start_param: '-1001234',
      },
      token,
    );

    const parsed = await validateInitData(initData, token, { maxAgeSeconds: 3600, nowSeconds: now });
    expect(parsed.user).toEqual({ id: 4242, first_name: 'Alice', username: 'alice' });
    expect(parsed.startParam).toBe('-1001234');
  });

  it('rejects tampered signature, expired auth_date, future skew, and duplicate keys', async () => {
    const valid = await signInitData(
      {
        auth_date: String(now - 30),
        user: JSON.stringify({ id: 4242, first_name: 'Alice' }),
      },
      token,
    );

    await expect(
      validateInitData(valid, '123456:wrong-token', { maxAgeSeconds: 3600, nowSeconds: now }),
    ).rejects.toThrow(InitDataError);

    const expired = await signInitData(
      {
        auth_date: String(now - 7200),
        user: JSON.stringify({ id: 4242, first_name: 'Alice' }),
      },
      token,
    );
    await expect(
      validateInitData(expired, token, { maxAgeSeconds: 3600, nowSeconds: now }),
    ).rejects.toThrow(InitDataError);

    const future = await signInitData(
      {
        auth_date: String(now + 120),
        user: JSON.stringify({ id: 4242, first_name: 'Alice' }),
      },
      token,
    );
    await expect(
      validateInitData(future, token, { maxAgeSeconds: 3600, nowSeconds: now }),
    ).rejects.toThrow(InitDataError);

    await expect(
      validateInitData(`${valid}&auth_date=${now}`, token, { maxAgeSeconds: 3600, nowSeconds: now }),
    ).rejects.toThrow('重复字段');
  });

  it('extracts tma Authorization header', () => {
    expect(extractTmaInitData('tma foo=bar')).toBe('foo=bar');
    expect(() => extractTmaInitData('Bearer foo')).toThrow(InitDataError);
    expect(() => extractTmaInitData(undefined)).toThrow(InitDataError);
  });
});
