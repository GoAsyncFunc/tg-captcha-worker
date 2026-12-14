import { env, SELF } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Repository } from '../../src/db/repository';
import { getChatCoordinator } from '../../src/do/chat-coordinator';
import { clearDb, createExternalMocks, postWebhook, type TgMockController } from '../helpers';

describe('Turnstile web verification & IP/ASN block integration', () => {
  let mocks: TgMockController;
  let updateSeq = 500;

  beforeAll(() => {
    mocks = createExternalMocks();
  });

  beforeEach(async () => {
    await clearDb();
    mocks.reset();
  });

  it('runs full Turnstile flow: PageVisit -> Failed -> Blocked (CIDR/ASN) -> Passed', async () => {
    const chatId = -1002001;
    const userId = 30001;
    const repo = new Repository(env.DB);
    await repo.saveGroupOverrides(chatId, {
      challenge_timeout: 60,
      challenge_timeout_action: 'kick',
      challenge_failed_action: 'kick',
      challenge_type: 'recaptcha',
      enable_global_blacklist: true,
      enable_ip_reputation: true,
      block_guest_bots: true,
    });
    await repo.addIpBlockRule('cidr', '108.187.4.0/24', 'captcha farm', 999001);
    await repo.addIpBlockRule('asn', '138995', 'spam ASN', 999001);

    // 1. User joins group
    await postWebhook({
      update_id: ++updateSeq,
      chat_member: {
        chat: { id: chatId, type: 'supergroup', title: 'Turnstile Group' },
        from: { id: userId, is_bot: false, first_name: 'WebUser' },
        date: 1750000000,
        old_chat_member: { status: 'left', user: { id: userId, is_bot: false, first_name: 'WebUser' } },
        new_chat_member: { status: 'member', user: { id: userId, is_bot: false, first_name: 'WebUser' } },
      },
    });

    // 2. User taps deep-link to DM /start <chatId>
    await postWebhook({
      update_id: ++updateSeq,
      message: {
        message_id: 10,
        date: 1750000001,
        chat: { id: userId, type: 'private' },
        from: { id: userId, is_bot: false, first_name: 'WebUser' },
        text: `/start ${chatId}`,
      },
    });

    const coordinator = getChatCoordinator(env, chatId);
    const session = await coordinator.findChallengeByUser(userId);
    expect(session).not.toBeNull();
    expect(session!.turnstileId).toBeTruthy();
    const challengeId = session!.turnstileId!;

    // 3. GET /recaptcha logs PageVisit and sets strict CSP + no-store
    const getRes = await SELF.fetch(`https://captcha.example.com/recaptcha?challenge=${challengeId}`, {
      headers: { 'CF-Connecting-IP': '203.0.113.10', 'User-Agent': 'TestBrowser/1.0' },
    });
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get('Cache-Control')).toBe('no-store');
    expect(getRes.headers.get('X-Frame-Options')).toBe('DENY');

    // 4. POST /recaptcha with failing Turnstile -> Failed
    mocks.setTurnstileResult(false);
    const failRes = await SELF.fetch(`https://captcha.example.com/recaptcha?challenge=${challengeId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'CF-Connecting-IP': '203.0.113.10',
      },
      body: 'cf-turnstile-response=bad-token',
    });
    expect(failRes.status).toBe(200);
    const failHtml = await failRes.text();
    expect(failHtml).toContain('验证状态异常，请再试一次！');

    // 5. POST /recaptcha with passing Turnstile from BLOCKED CIDR -> Blocked with identical error, session kept!
    mocks.setTurnstileResult(true);
    const blockedRes = await SELF.fetch(`https://captcha.example.com/recaptcha?challenge=${challengeId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'CF-Connecting-IP': '108.187.4.79',
      },
      body: 'cf-turnstile-response=good-token',
    });
    expect(blockedRes.status).toBe(200);
    const blockedHtml = await blockedRes.text();
    expect(blockedHtml).toContain('验证状态异常，请再试一次！');
    expect(blockedHtml).not.toContain('封锁');
    expect(await coordinator.containsUser(userId)).toBe(true);

    // 6. POST /recaptcha from blocked ASN via request.cf.asn -> also Blocked!
    const asnBlockedRes = await SELF.fetch(`https://captcha.example.com/recaptcha?challenge=${challengeId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'CF-Connecting-IP': '198.51.100.55',
      },
      body: 'cf-turnstile-response=good-token',
      cf: { asn: 138995, asOrganization: 'Spam Net', country: 'US' },
    });
    expect(await asnBlockedRes.text()).toContain('验证状态异常，请再试一次！');
    expect(await coordinator.containsUser(userId)).toBe(true);

    // 7. POST /recaptcha from clean IP -> Passed, member unrestricted, session claimed
    const passRes = await SELF.fetch(`https://captcha.example.com/recaptcha?challenge=${challengeId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'CF-Connecting-IP': '203.0.113.20',
      },
      body: 'cf-turnstile-response=good-token',
      cf: { asn: 13335, asOrganization: 'Cloudflare', country: 'JP', city: 'Tokyo' },
    });
    expect(passRes.status).toBe(200);
    expect(await passRes.text()).toContain('验证已完成');
    expect(await coordinator.containsUser(userId)).toBe(false);

    // Verify all log actions were stored with ASN & geo metadata
    const logs = await repo.logsByChallenge(challengeId);
    const actions = new Set(logs.map((l) => l.action));
    expect(actions).toEqual(new Set(['PageVisit', 'Failed', 'Blocked', 'Passed']));
    const passedLog = logs.find((l) => l.action === 'Passed')!;
    expect(passedLog.asn).toBe(13335);
    expect(passedLog.asOrg).toBe('Cloudflare');
    expect(passedLog.location).toBe('JP - Tokyo');

    // Replay same challenge link -> 404
    const replayRes = await SELF.fetch(`https://captcha.example.com/recaptcha?challenge=${challengeId}`);
    expect(replayRes.status).toBe(404);
  });
});
