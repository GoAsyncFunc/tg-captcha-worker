import { SELF } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { normalizeAdminPath } from '../../src/auth/web-session';
import { clearDb, createExternalMocks, postWebhook, type TgMockController } from '../helpers';

describe('Personal hidden Web Admin (/weblogin + custom ADMIN_PATH)', () => {
  let mocks: TgMockController;
  let updateSeq = 3000;

  beforeAll(() => {
    mocks = createExternalMocks();
  });

  beforeEach(async () => {
    await clearDb();
    mocks.reset();
  });

  it('rejects predictable ADMIN_PATH values and hides unauthenticated routes as 404', async () => {
    expect(normalizeAdminPath('admin')).toBeNull();
    expect(normalizeAdminPath('login')).toBeNull();
    expect(normalizeAdminPath('ab')).toBeNull();
    expect(normalizeAdminPath('/ops-secret-9x7k2m/')).toBe('/ops-secret-9x7k2m');

    expect((await SELF.fetch('https://captcha.example.com/admin')).status).toBe(404);
    expect((await SELF.fetch('https://captcha.example.com/ops-secret-9x7k2m/')).status).toBe(404);
    expect((await SELF.fetch('https://captcha.example.com/ops-secret-9x7k2m/auth?token=invalid')).status).toBe(404);
  });

  it('issues one-time /weblogin link, authenticates via Cookie, and supports instant Telegram revoke', async () => {
    // Non-admin /weblogin is ignored silently
    await postWebhook({
      update_id: ++updateSeq,
      message: {
        message_id: 1,
        date: 1750000000,
        chat: { id: 12345, type: 'private' },
        from: { id: 12345, is_bot: false, first_name: 'Stranger' },
        text: '/weblogin',
      },
    });
    expect(mocks.calls).toHaveLength(0);

    // Owner /weblogin issues one-time URL + revoke callback
    await postWebhook({
      update_id: ++updateSeq,
      message: {
        message_id: 2,
        date: 1750000001,
        chat: { id: 999001, type: 'private' },
        from: { id: 999001, is_bot: false, first_name: 'Owner' },
        text: '/weblogin',
      },
    });

    const msg = mocks.calls.find((c) => c.method === 'sendMessage' && c.params.chat_id === 999001);
    expect(msg).toBeDefined();
    const kb = (msg!.params.reply_markup as { inline_keyboard: Array<Array<{ url?: string; callback_data?: string }>> })
      .inline_keyboard;
    const loginUrl = kb[0]![0]!.url!;
    const revokeData = kb[1]![0]!.callback_data!;
    expect(loginUrl).toContain('/ops-secret-9x7k2m/auth?token=');
    expect(revokeData).toMatch(/^weblogin:revoke:ws_/);

    // Redeem one-time token -> 302 + HttpOnly Secure Cookie
    const authRes = await SELF.fetch(loginUrl, { redirect: 'manual' });
    expect(authRes.status).toBe(302);
    const setCookie = authRes.headers.get('Set-Cookie') ?? '';
    expect(setCookie).toContain('__Host-admin_session=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    const cookiePair = setCookie.split(';')[0]!;

    // Replaying the same one-time link MUST fail (404)
    const replayRes = await SELF.fetch(loginUrl, { redirect: 'manual' });
    expect(replayRes.status).toBe(404);

    // Cookie grants access to hidden Web Admin page + global & chat APIs
    const pageRes = await SELF.fetch('https://captcha.example.com/ops-secret-9x7k2m/', {
      headers: { Cookie: cookiePair },
    });
    expect(pageRes.status).toBe(200);
    expect(await pageRes.text()).toContain('个人隐藏管理后台');

    const overviewRes = await SELF.fetch('https://captcha.example.com/miniapp/api/admin/overview', {
      headers: { Cookie: cookiePair },
    });
    expect(overviewRes.status).toBe(200);

    const chatGuardRes = await SELF.fetch('https://captcha.example.com/miniapp/api/chats/-1007001/guard', {
      headers: { Cookie: cookiePair },
    });
    expect(chatGuardRes.status).toBe(200);

    // Owner taps revoke button in Telegram -> session cookie immediately invalidated!
    await postWebhook({
      update_id: ++updateSeq,
      callback_query: {
        id: 'cb-revoke-web',
        from: { id: 999001, is_bot: false, first_name: 'Owner' },
        message: { message_id: 1001, date: 1, chat: { id: 999001, type: 'private' } },
        data: revokeData,
      },
    });

    const afterRevokePage = await SELF.fetch('https://captcha.example.com/ops-secret-9x7k2m/', {
      headers: { Cookie: cookiePair },
    });
    expect(afterRevokePage.status).toBe(404);

    const afterRevokeApi = await SELF.fetch('https://captcha.example.com/miniapp/api/admin/overview', {
      headers: { Cookie: cookiePair },
    });
    expect(afterRevokeApi.status).toBe(401);
  });
});
