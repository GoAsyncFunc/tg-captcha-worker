import { applyD1Migrations, env, fetchMock, SELF } from 'cloudflare:test';
import type { D1Migration } from '@cloudflare/vitest-pool-workers/config';

export interface RecordedTgCall {
  method: string;
  params: Record<string, unknown>;
}

let migrationsApplied = false;

export async function ensureDbReady(): Promise<void> {
  if (!migrationsApplied) {
    const migrations = (env as unknown as { TEST_MIGRATIONS: D1Migration[] }).TEST_MIGRATIONS;
    await applyD1Migrations(env.DB, migrations);
    migrationsApplied = true;
  }
}

export async function clearDb(): Promise<void> {
  await ensureDbReady();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM group_config'),
    env.DB.prepare('DELETE FROM blacklist_user'),
    env.DB.prepare('DELETE FROM ip_block_rule'),
    env.DB.prepare('DELETE FROM recaptcha_log'),
    env.DB.prepare('DELETE FROM turnstile_index'),
    env.DB.prepare('DELETE FROM global_settings'),
    env.DB.prepare('DELETE FROM group_registry'),
    env.DB.prepare('DELETE FROM ad_samples'),
    env.DB.prepare('DELETE FROM review_cases'),
    env.DB.prepare('DELETE FROM federation_groups'),
    env.DB.prepare('DELETE FROM federation_cases'),
    env.DB.prepare('DELETE FROM appeals'),
    env.DB.prepare('DELETE FROM admin_audit'),
    env.DB.prepare('DELETE FROM preview_tickets'),
    env.DB.prepare('DELETE FROM backup_snapshots'),
    env.DB.prepare('DELETE FROM web_login_tokens'),
    env.DB.prepare('DELETE FROM web_sessions'),
  ]);
}

export interface TgMockController {
  calls: RecordedTgCall[];
  setHandler(
    method: string,
    handler: (params: Record<string, unknown>) => { ok: boolean; result?: unknown; error_code?: number; description?: string },
  ): void;
  setTurnstileResult(success: boolean): void;
  setDohAsn(asn: number | null, org?: string): void;
  setCasListed(userId: number, listed: boolean): void;
  reset(): void;
}

export function createExternalMocks(): TgMockController {
  fetchMock.activate();
  fetchMock.disableNetConnect();

  const calls: RecordedTgCall[] = [];
  const customHandlers = new Map<
    string,
    (params: Record<string, unknown>) => { ok: boolean; result?: unknown; error_code?: number; description?: string }
  >();
  let nextMessageId = 1000;
  let turnstileSuccess = true;
  let dohAsn: { number: number; org: string } | null = { number: 13335, org: 'CLOUDFLARENET' };
  const casMap = new Map<number, boolean>();

  const tgPool = fetchMock.get('https://api.telegram.org');
  tgPool
    .intercept({ path: /\/bot[^/]+\/([^/]+)/, method: 'POST' })
    .reply((opts) => {
      const match = /\/bot[^/]+\/([^/?]+)/.exec(String(opts.path));
      const method = match?.[1] ?? 'unknown';
      const params = opts.body ? (JSON.parse(String(opts.body)) as Record<string, unknown>) : {};
      calls.push({ method, params });

      const custom = customHandlers.get(method);
      if (custom) {
        const res = custom(params);
        return {
          statusCode: res.ok ? 200 : res.error_code ?? 400,
          data: JSON.stringify(res),
          responseOptions: { headers: { 'Content-Type': 'application/json' } },
        };
      }

      if (method === 'sendMessage') {
        const msgId = ++nextMessageId;
        return {
          statusCode: 200,
          data: JSON.stringify({
            ok: true,
            result: {
              message_id: msgId,
              date: Math.floor(Date.now() / 1000),
              chat: { id: params.chat_id, type: 'supergroup' },
              text: params.text,
            },
          }),
          responseOptions: { headers: { 'Content-Type': 'application/json' } },
        };
      }
      if (method === 'getChat') {
        return {
          statusCode: 200,
          data: JSON.stringify({
            ok: true,
            result: {
              id: params.chat_id,
              type: 'supergroup',
              title: `Group ${params.chat_id}`,
              permissions: { can_send_messages: true },
            },
          }),
          responseOptions: { headers: { 'Content-Type': 'application/json' } },
        };
      }
      if (method === 'getChatMember') {
        return {
          statusCode: 200,
          data: JSON.stringify({
            ok: true,
            result: {
              status: 'member',
              user: { id: params.user_id, is_bot: false, first_name: 'Member' },
            },
          }),
          responseOptions: { headers: { 'Content-Type': 'application/json' } },
        };
      }
      return {
        statusCode: 200,
        data: JSON.stringify({ ok: true, result: true }),
        responseOptions: { headers: { 'Content-Type': 'application/json' } },
      };
    })
    .persist();

  const cfPool = fetchMock.get('https://challenges.cloudflare.com');
  cfPool
    .intercept({ path: '/turnstile/v0/siteverify', method: 'POST' })
    .reply(() => ({
      statusCode: 200,
      data: JSON.stringify({
        success: turnstileSuccess,
        'error-codes': turnstileSuccess ? [] : ['invalid-input-response'],
      }),
      responseOptions: { headers: { 'Content-Type': 'application/json' } },
    }))
    .persist();

  const dohPool = fetchMock.get('https://cloudflare-dns.com');
  dohPool
    .intercept({ path: /\/dns-query.*/, method: 'GET' })
    .reply((opts) => {
      if (!dohAsn) {
        return {
          statusCode: 200,
          data: JSON.stringify({ Answer: [] }),
          responseOptions: { headers: { 'Content-Type': 'application/json' } },
        };
      }
      const isOrg = String(opts.path).includes('AS');
      const txt = isOrg
        ? `"${dohAsn.number} | US | arin | 2020-01-01 | ${dohAsn.org}"`
        : `"${dohAsn.number} | 1.1.1.0/24 | US | arin | 2020-01-01"`;
      return {
        statusCode: 200,
        data: JSON.stringify({ Answer: [{ data: txt }] }),
        responseOptions: { headers: { 'Content-Type': 'application/json' } },
      };
    })
    .persist();

  const casPool = fetchMock.get('https://api.cas.chat');
  casPool
    .intercept({ path: /\/check\?user_id=\d+/, method: 'GET' })
    .reply((opts) => {
      const m = /user_id=(\d+)/.exec(String(opts.path));
      const uid = m ? Number(m[1]) : 0;
      return {
        statusCode: 200,
        data: JSON.stringify({ ok: casMap.get(uid) === true }),
        responseOptions: { headers: { 'Content-Type': 'application/json' } },
      };
    })
    .persist();

  return {
    calls,
    setHandler(method, handler) {
      customHandlers.set(method, handler);
    },
    setTurnstileResult(success) {
      turnstileSuccess = success;
    },
    setDohAsn(asn, org = 'TEST-ORG') {
      dohAsn = asn === null ? null : { number: asn, org };
    },
    setCasListed(userId, listed) {
      casMap.set(userId, listed);
    },
    reset() {
      calls.length = 0;
      customHandlers.clear();
      casMap.clear();
      turnstileSuccess = true;
      dohAsn = { number: 13335, org: 'CLOUDFLARENET' };
    },
  };
}

export async function postWebhook(update: Record<string, unknown>, secret = 'test-webhook-secret'): Promise<Response> {
  return SELF.fetch('https://captcha.example.com/webhook', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Telegram-Bot-Api-Secret-Token': secret,
    },
    body: JSON.stringify(update),
  });
}

export async function makeSignedInitData(
  user: { id: number; first_name: string; username?: string },
  botToken = '123456:test-bot-token',
): Promise<string> {
  const fields: Record<string, string> = {
    auth_date: String(Math.floor(Date.now() / 1000)),
    user: JSON.stringify(user),
  };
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
  return new URLSearchParams({ ...fields, hash }).toString();
}
